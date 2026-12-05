import { append, el, clear, field } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { store } from '../lib/store.js';
import { formatTotals, formatMoney, totalsByCurrency } from '../lib/money.js';
import { formatDate, monthKey } from '../lib/dates.js';
import { REPORT_STATUSES, STATUS_LABEL, nextStatus, transitionLabel, isEditable, reportTotals, reportExpenses,
  suggestReportTitle, reportDay, settlementDifference } from '../lib/reports.js';
import { statusBadge, expenseListByDay, emptyState, skeletonList, sectionHead, expenseRow } from '../ui/common.js';
import { openModal, confirmDialog } from '../ui/modal.js';
import { toast } from '../ui/toast.js';
import { openExpenseForm } from '../ui/expenseform.js';
import { openReceiptViewer } from '../ui/receipt.js';
import { downloadBlob, reportCSV } from '../lib/export.js';
import { eventBookings } from './event-bookings.js';

const locationLabel = (report) => report.location ? `${report.location} · ${report.timeZone}` : 'Browser calendar';
const localDate = (report, at) => formatDate(reportDay(report, new Date(at)));
const reportStatus = (report, status = report.status) => report.event && status === 'reimbursed' ? 'Closed' : STATUS_LABEL[status];

function downloadCSV({text, filename}) {
  downloadBlob(new Blob([text], {type: 'text/csv;charset=utf-8'}), filename);
}

function ccReimbursement(receipt) {
  if (!receipt || !/^transfer:[a-f0-9]{64}$/.test(receipt.reference)) return null;
  return el('section.card', {'aria-label':'CC reimbursement'}, sectionHead('CC reimbursement'),
    el('p', {}, `${receipt.recipientName ?? receipt.recipient} received ${receipt.amount} CC.`),
    el('p', {}, `${receipt.senderName ?? receipt.sender} paid ${receipt.totalDebit} CC including a ${receipt.fee} CC Treasury fee.`),
    el('p', {}, receipt.terms),
    el('p.quiet-note', {style:{overflowWrap:'anywhere'}}, `Ledger reference ${receipt.reference}`));
}

function revisionHistory(report, expenses, previous) {
  const difference = settlementDifference(expenses, previous);
  const delta = [...difference].map(([code, value]) => `${code} ${formatMoney(value, code, {signed: true})}`).join(' · ');
  return el('section.card.report-revisions', {},
    sectionHead('Reimbursement history'),
    el('p.quiet-note', {}, `Difference from revision ${previous.revision} · ${delta || 'No change'}`),
    ...[...report.revisions].reverse().map((revision) => el('details.quiet-note', {},
      el('summary', {}, `Revision ${revision.revision} · ${localDate(revision, revision.reimbursedAt)} · ${formatTotals(totalsByCurrency(revision.expenses), store.settings.baseCurrency)}`),
      el('p', {}, revision.reason),
      ccReimbursement(revision.ccReimbursement),
      el('button.btn.btn-outline.btn-sm', {type: 'button', onclick: () => downloadCSV(reportCSV(report, expenses, store.categories, revision))},
        `Download revision ${revision.revision} CSV`),
      ...revision.expenses.filter(({receiptPath}) => !!receiptPath).map((expense) => el('p', {},
        el('button.btn.btn-ghost.btn-sm', {type: 'button', onclick: () => openReceiptViewer(expense)},
          `Original receipt for ${expense.merchant}`))))));
}

function correctionForm(report) {
  const reason = el('textarea.textarea', {rows: 3, required: true, maxlength: 500, name: 'correction-reason'});
  const save = el('button.btn.btn-primary', {type: 'submit'}, 'Create draft correction');
  const feedback = el('p.muted', {role: 'status'});
  const form = el('form', {onsubmit: async (event) => {
    event.preventDefault();
    save.disabled = true;
    try {
      await store.startCorrection(report.id, reason.value);
      modal.close();
      toast('Draft correction created');
    } catch (error) {
      save.disabled = false;
      feedback.textContent = error.message;
    }
  }}, field('Reason for correction', reason), feedback, save);
  const modal = openModal({title: 'Correct a reimbursed report', content: form});
}

export function reportsView({ navigate, params }) {
  return params?.id ? reportDetail({ navigate, id: params.id }) : reportsList({ navigate });
}

/* ------------------------------------------------------------ list */

function reportsList({ navigate }) {
  const root = el('section.view', { 'aria-labelledby': 'rep-title' });
  let filter = 'open';
  let locationFilter = '';
  const location = el('select.select', { 'aria-label': 'Report location', onchange: () => { locationFilter = location.value; render(); } });
  const listWrap = el('div', { 'aria-busy': 'true' }, skeletonList(3));
  const seg = el('div.segmented', { role: 'group', 'aria-label': 'Filter reports' },
    ['open', 'reimbursed', 'all'].map((f) => el('button', {
      type: 'button', 'aria-pressed': f === filter,
      onclick: (e) => { filter = f; for (const b of seg.children) b.setAttribute('aria-pressed', String(b === e.currentTarget)); render(); },
    }, f === 'open' ? 'Open' : f === 'reimbursed' ? 'Reimbursed' : 'All')));

  root.append(
    el('div.page-head', {},
      el('div', {}, el('h1.page-title', { id: 'rep-title' }, 'Reports'), el('p.page-sub', {}, 'Bundle expenses and track them to reimbursement')),
      el('div.page-actions', {},
        el('button.btn.btn-outline', {type: 'button', onclick: () => openReportForm({event: true, onSaved: (r) => navigate(`#/reports/${r.id}`)})}, 'New event report'),
        el('button.btn.btn-primary', { type: 'button', html: icon('plus', 16, 2.2), onclick: () => openReportForm({ onSaved: (r) => navigate(`#/reports/${r.id}`) }) }, 'New report'))),
    el('div.filter-bar', {}, seg, location),
    listWrap
  );

  let all = [];
  let alive = true;
  async function render() {
    try { all = await store.loadAll(); } catch (err) { console.error(err); }
    if (!alive) return;
    const locations = [...new Set(store.reports.map(locationLabel))].sort();
    location.replaceChildren(el('option', {value: ''}, 'All locations'),
      ...locations.map((name) => el('option', {value: name, selected: name === locationFilter}, name)));
    const reports = store.reports.filter((r) => (!locationFilter || locationLabel(r) === locationFilter)
      && (filter === 'all' || (filter === 'reimbursed' ? r.status === 'reimbursed' : r.status !== 'reimbursed')));
    clear(listWrap);
    listWrap.setAttribute('aria-busy', 'false');
    if (!store.reports.length) {
      listWrap.append(emptyState({ icon: 'folder', title: 'No reports yet', text: 'A report groups expenses for a trip, a month, or a project, then moves from draft to submitted, approved, and reimbursed.', action: { label: 'Create a report', icon: 'plus', onClick: () => openReportForm({ onSaved: (r) => navigate(`#/reports/${r.id}`) }) } }));
      return;
    }
    if (!reports.length) {
      listWrap.append(emptyState({ icon: 'folder', title: 'No reports match these filters' }));
      return;
    }
    const ids = new Set(reports.map(({id}) => id));
    const total = totalsByCurrency(all.filter(({reportId}) => ids.has(reportId)));
    listWrap.append(el('p.quiet-note', {}, `${reports.length} ${reports.length === 1 ? 'report' : 'reports'} · ${formatTotals(total, store.settings.baseCurrency)}`),
      el('div.report-grid', {}, reports.map((r) => reportCard(r, all))));
  }

  function reportCard(r, expenses) {
    const t = reportTotals(r, expenses);
    const step = REPORT_STATUSES.indexOf(r.status);
    return el('a.report-card', { href: `#/reports/${r.id}` },
      el('div.row.between', {}, el('h3.report-card-title.truncate', {}, r.title), statusBadge(r.status, reportStatus(r))),
      el('div.report-card-total', {}, formatTotals(t.byCurrency, store.settings.baseCurrency)),
      el('p.report-card-meta', {}, `${locationLabel(r)} · ${reportDay(r)} · Revision ${r.revision ?? 1}`),
      el('div.report-card-meta', {},
        `${t.count} expense${t.count === 1 ? '' : 's'}`,
        t.count ? `, ${t.withReceipt}/${t.count} with receipts` : '',
        r.status === 'reimbursed' && r.reimbursedAt ? `, paid ${localDate(r, r.reimbursedAt)}` : ''),
      el('ol.steps', { 'aria-label': `Status: ${reportStatus(r)}` }, REPORT_STATUSES.map((s, i) => el('li', { className: `step${i <= step ? ' done' : ''}`, 'aria-current': s === r.status ? 'step' : null }, el('span.visually-hidden', {}, reportStatus(r,s)))))
    );
  }

  const onChange = () => render();
  store.addEventListener('change', onChange);
  root.destroy = () => { alive = false; store.removeEventListener('change', onChange); };
  render();
  return root;
}

/* ------------------------------------------------------------ detail */

function reportDetail({ navigate, id }) {
  const root = el('section.view.report-detail', { 'aria-labelledby': 'rep-title' });
  let alive = true;
  let renderVersion = 0;

  async function render() {
    const version = ++renderVersion;
    const report = store.report(id);
    if (!report) {
      clear(root);
      root.append(el('a.back-link', { href: '#/reports', html: icon('chevL', 16, 2.2) }, 'Reports'),
        emptyState({ icon: 'folder', title: 'Report not found', text: 'It may have been deleted.' }));
      return;
    }
    let all = [];
    try { all = await store.loadAll(); } catch (err) { console.error(err); }
    if (!alive || version !== renderVersion) return;
    clear(root);
    const expenses = reportExpenses(report, all);
    const t = reportTotals(report, expenses);
    const editable = isEditable(report);
    const previous = report.revisions?.at(-1);
    const next = nextStatus(report.status);
    const missingReceipts = expenses.filter((e) => !e.receiptPath).length;

    const primary = next && el('button.btn.btn-primary', {
      type: 'button', html: icon(next === 'submitted' ? 'send' : next === 'approved' ? 'badge' : 'banknote', 16, 2.2),
      onclick: async () => {
        if (next === 'submitted' && !report.event && !expenses.length) { toast('Add at least one expense before submitting', { icon: 'info' }); return; }
        if (next === 'submitted' && missingReceipts) {
          const ok = await confirmDialog({ title: 'Submit without every receipt?', message: `${missingReceipts} expense${missingReceipts === 1 ? ' has' : 's have'} no receipt attached. You can still submit, but the expenses are locked until the report is withdrawn.`, confirmLabel: 'Submit anyway', danger: false });
          if (!ok) return;
        }
        try { await store.transitionReport(id, next); toast(`Report ${reportStatus(report,next).toLowerCase()}`); } catch (err) { toast(err.message); }
      },
    }, report.event && next === 'reimbursed' ? 'Close paid event'
      : previous && next === 'reimbursed' ? 'Record correction settled' : transitionLabel(report.status));

    const more = el('div.page-actions', {},
      report.status === 'submitted' && el('button.btn.btn-ghost', { type: 'button', html: icon('undo', 16, 2.2), onclick: async () => {
        try { await store.transitionReport(id, 'draft'); toast('Report back in draft'); } catch (error) { toast(error.message); }
      } }, 'Withdraw'),
      report.status === 'reimbursed' && el('button.btn.btn-outline', { type: 'button', onclick: () => correctionForm(report) }, 'Start correction'),
      el('button.btn.btn-outline', { type: 'button', html: icon('sheet', 16, 2.2), onclick: () => {
        if (!expenses.length) { toast('Nothing to export', { icon: 'info' }); return; }
        downloadCSV(reportCSV(report, expenses, store.categories, report.settlement));
      } }, 'CSV'),
      el('button.btn.btn-outline', { type: 'button', html: icon('printer', 16, 2.2), onclick: () => window.print() }, 'Print'),
      editable && el('button.icon-btn', { type: 'button', html: icon('pencil', 18, 2), 'aria-label': 'Edit report', title: 'Edit', onclick: () => openReportForm({ report }) }),
      editable && !previous && el('button.icon-btn.danger', { type: 'button', html: icon('trash', 18, 2), 'aria-label': 'Delete report', title: 'Delete', onclick: async () => {
        const ok = await confirmDialog({ title: 'Delete this report?', message: 'Its expenses are kept and go back to “not in a report”.', confirmLabel: 'Delete report' });
        if (!ok) return;
        try { await store.deleteReport(id); toast('Report deleted', { icon: 'trash' }); navigate('#/reports'); } catch (err) { console.error(err); toast('Couldn’t delete', { icon: 'wifiOff' }); }
      } }),
      primary
    );

    const step = REPORT_STATUSES.indexOf(report.status);
    const timeline = el('ol.timeline', { 'aria-label': 'Report progress' }, REPORT_STATUSES.map((s, i) => {
      const at = { submitted: report.submittedAt, approved: report.approvedAt, reimbursed: report.reimbursedAt,
        draft: previous?.correctedAt ?? report.createdAt }[s];
      return el('li', { className: `tl-step${i <= step ? ' done' : ''}${s === report.status ? ' current' : ''}`, 'aria-current': s === report.status ? 'step' : null },
        el('span.tl-dot', { 'aria-hidden': 'true' }),
        el('span.tl-label', {}, reportStatus(report,s)),
        el('span.tl-date', {}, i <= step && at ? localDate(report, at) : ''));
    }));

    append(root, [
      el('a.back-link', { href: '#/reports', html: icon('chevL', 16, 2.2) }, 'Reports'),
      el('div.page-head', {},
        el('div', {},
          el('div.row', {}, el('h1.page-title', { id: 'rep-title' }, report.title), statusBadge(report.status, reportStatus(report))),
          el('p.page-sub', {}, `${locationLabel(report)} · ${reportDay(report)} · Revision ${report.revision ?? 1}`),
          report.notes && el('p.page-sub', {}, report.notes)),
        more),
      el('div.report-summary.card', {},
        el('div.report-total', {}, el('span.label', {}, 'Total'), el('span.value', {}, formatTotals(t.byCurrency, store.settings.baseCurrency))),
        el('div.report-facts', {},
          fact('receipt', `${t.withReceipt}/${t.count}`, 'with receipts'),
          fact('circleCheck', `${t.reconciled}/${t.count}`, report.event ? 'matched to a statement' : 'reconciled'),
          fact('layers', String(t.count), t.count === 1 ? 'expense' : 'expenses')),
        timeline),
      !editable && el('div.banner', {}, el('span', { html: icon('info', 15, 2.2) }), el('span.grow', {},
        report.status === 'submitted' ? 'Withdraw this report to edit its expenses.' : report.status === 'approved'
          ? report.event ? 'Record the remaining payments before closing the event.' : 'This report is approved. Record reimbursement once it has been paid.'
          : 'This report is locked. Start a correction to change expenses.')),
      previous && revisionHistory(report, expenses, previous),
      ccReimbursement(report.settlement?.ccReimbursement),
      report.event && eventBookings(report, expenses),
      el('div.card', {},
        sectionHead('Expenses', editable && el('button.btn.btn-outline.btn-sm', { type: 'button', html: icon('plus', 14, 2.2), onclick: () => openAddExpenses(report, all) }, 'Add expenses')),
        expenses.length
          ? expenseListByDay(expenses, (e) => ({
            onClick: () => openExpenseForm({ expense: e }), showDate: false,
            trail: el('div.trail', {}, el('div.amount', {}, formatMoney(e.amount, e.currency)),
              editable && el('button.icon-btn', { type: 'button', html: icon('x', 16, 2.2), 'aria-label': `Remove ${e.merchant} from report`, title: 'Remove from report',
                onclick: (ev) => { ev.stopPropagation(); store.setReport([e.id], null).then(() => toast('Removed from report')).catch(() => toast('Couldn’t remove', { icon: 'wifiOff' })); } })),
          }), {timeZone: report.timeZone})
          : emptyState({ icon: 'receipt', title: 'No expenses in this report', text: editable ? 'Add expenses you have already captured, or capture new ones and pick this report when saving.' : '', action: editable ? { label: 'Add expenses', icon: 'plus', onClick: () => openAddExpenses(report, all) } : null }))
    ]);
  }

  function fact(ic, value, label) {
    return el('div.fact', { html: icon(ic, 16, 2) }, el('span.fact-value', {}, value), el('span.fact-label', {}, label));
  }

  function openAddExpenses(report, all) {
    const candidates = all.filter((e) => !e.reportId);
    const picked = new Set();
    const list = el('div');
    const addBtn = el('button.btn.btn-primary', { type: 'button', disabled: true }, 'Add');
    const renderList = () => {
      clear(list);
      if (!candidates.length) { list.append(el('p.muted', {}, 'Every expense is already in a report. Capture a new one and pick this report when saving.')); return; }
      list.append(expenseListByDay(candidates, (e) => ({
        onClick: () => { if (picked.has(e.id)) picked.delete(e.id); else picked.add(e.id); addBtn.disabled = !picked.size; addBtn.textContent = picked.size ? `Add ${picked.size}` : 'Add'; renderList(); },
        showDate: false, selected: picked.has(e.id), onToggle: (on) => { if (on) picked.add(e.id); else picked.delete(e.id); addBtn.disabled = !picked.size; addBtn.textContent = picked.size ? `Add ${picked.size}` : 'Add'; renderList(); },
      }), { totals: false, timeZone: report.timeZone }));
    };
    renderList();
    addBtn.onclick = async () => {
      addBtn.disabled = true;
      try { await store.setReport([...picked], report.id); modal.close(); toast(`${picked.size} added to ${report.title}`); } catch (err) { console.error(err); addBtn.disabled = false; toast('Couldn’t add', { icon: 'wifiOff' }); }
    };
    const modal = openModal({ title: 'Add expenses', content: el('div', {}, list, el('div.row.end', {}, el('button.btn.btn-ghost', { type: 'button', onclick: () => modal.close() }, 'Cancel'), addBtn)) });
  }

  const onChange = () => render();
  store.addEventListener('change', onChange);
  root.destroy = () => { alive = false; store.removeEventListener('change', onChange); };
  render();
  return root;
}

/* ------------------------------------------------------------ create / edit */

export function openReportForm({ report = null, event = !!report?.event, onSaved = null } = {}) {
  const title = el('input.input', { type: 'text', value: report?.title || '', placeholder: suggestReportTitle(monthKey()), maxlength: 80 });
  const notes = el('textarea.textarea', { rows: 2, placeholder: 'Purpose, cost centre, trip' }, report?.notes || '');
  const location = el('input.input', {type: 'text', name: 'location', value: report?.location || '', maxlength: 80, list: 'report-locations'});
  const timeZone = el('input.input', {type: 'text', name: 'timeZone', value: report?.timeZone || '', list: 'expense-time-zones', spellcheck: false});
  const startDate = el('input.input', {type: 'date', value: report?.event?.startDate ?? reportDay(report), required: event});
  const endDate = el('input.input', {type: 'date', value: report?.event?.endDate ?? startDate.value, required: event});
  const known = new Map(store.reports.filter((item) => item.location).map((item) => [item.location, item.timeZone]));
  const zones = Intl.supportedValuesOf?.('timeZone') ?? ['America/Los_Angeles', 'Asia/Tokyo', 'Europe/London'];
  location.addEventListener('change', () => { if (known.has(location.value)) timeZone.value = known.get(location.value); });
  const feedback = el('p.muted', {role: 'status'});
  const save = el('button.btn.btn-primary', { type: 'submit' }, report ? 'Save' : 'Create report');
  const form = el('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      save.disabled = true;
      try {
        const data = { title: title.value.trim() || title.placeholder, notes: notes.value.trim(),
          location: location.value, timeZone: timeZone.value };
        if (event) data.event = {startDate: startDate.value, endDate: endDate.value};
        const saved = report ? await store.updateReport(report.id, data) : await store.createReport(data);
        modal.close();
        toast(report ? 'Report updated' : 'Report created');
        onSaved?.(saved);
      } catch (err) { save.disabled = false; feedback.textContent = err.message; }
    },
  },
    field('Title', title),
    event && el('div.field-row', {}, field('Start date', startDate), field('End date', endDate)),
    el('div.field-row', {}, field('Location', location), field('IANA time zone', timeZone)),
    el('datalist', {id: 'report-locations'}, ...[...known.keys()].map((name) => el('option', {value: name}))),
    el('datalist', {id: 'expense-time-zones'}, ...zones.map((zone) => el('option', {value: zone}))),
    field('Notes', notes, { hint: '(optional)' }),
    feedback,
    el('div.row.end', {}, el('button.btn.btn-ghost', { type: 'button', onclick: () => modal.close() }, 'Cancel'), save));
  const modal = openModal({ title: report ? 'Edit report' : event ? 'New event report' : 'New report', content: form });
  return modal;
}
