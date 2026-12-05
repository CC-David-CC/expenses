/**
 * In-memory workspace data layer. Small, hot documents live in KV; expenses live in one
 * file per month under the app's data folder so loading never scans history;
 * receipts are files next to them; statement lines share one file.
 *
 *   KV  exp:settings:v1     base currency, theme, flags (a few hundred bytes)
 *   KV  exp:categories:v1   category list
 *   KV  exp:months:v1       index of month files, newest first
 *   FS  expenses-data/exp-YYYY-MM.json     expenses, one file per month
 *   FS  expenses-data/reports.json         expense reports (expenses point at them by id)
 *   FS  expenses-data/statements.json      imported statement lines
 *   FS  expenses-data/receipts/<expenseId>.<ext>
 *
 * KV never holds files or growing documents: only small, hot values.
 *
 * Writes to the same file are serialised through a per-path queue so quick
 * successive edits cannot clobber each other.
 */

import { uid, round2, extensionFor } from './util.js';
import { monthKey, todayISO } from './dates.js';
import {workspace} from './workspace.js';
import { applyTransition, canTransition, isEditable, reportDay, reportLocation, settlementSnapshot } from './reports.js';
import { checkEventReady, eventCents, eventDates, eventInvoice, eventPayments, newBooking, newEventPayment, validateEventBackup } from './events.js';

export const KV_KEYS = {
  settings: 'exp:settings:v1',
  categories: 'exp:categories:v1',
  months: 'exp:months:v1',
};

export const DATA_DIR = 'expenses-data';
export const RECEIPTS_DIR = `${DATA_DIR}/receipts`;
export const STATEMENTS_PATH = `${DATA_DIR}/statements.json`;
export const REPORTS_PATH = `${DATA_DIR}/reports.json`;
export const monthPath = (key) => `${DATA_DIR}/exp-${key}.json`;

export const DEFAULT_SETTINGS = {
  baseCurrency: 'USD',
  theme: 'system',
  onboarded: false,
  sampleData: false,
};

export const DEFAULT_CATEGORIES = [
  { id: 'meals', name: 'Meals', icon: 'utensils', slot: 2 },
  { id: 'travel', name: 'Travel', icon: 'plane', slot: 1 },
  { id: 'lodging', name: 'Lodging', icon: 'bed', slot: 7 },
  { id: 'transport', name: 'Ground transport', icon: 'car', slot: 3 },
  { id: 'office', name: 'Office supplies', icon: 'paperclip', slot: 4 },
  { id: 'software', name: 'Software', icon: 'laptop', slot: 5 },
  { id: 'entertainment', name: 'Client entertainment', icon: 'wine', slot: 8 },
  { id: 'other', name: 'Other', icon: 'tag', slot: 6 },
];

export const EXPORT_VERSION = 1;
const BOOK_EDITS = Symbol('book edits');
const RECONCILIATION_FIELDS = new Set(['reconciled', 'reconciledAt', 'statementLineId']);

function parseValue(v, fallback) {
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch { return fallback; }
  }
  return v;
}

export function normalizeExpense(input, now = Date.now()) {
  const amount = round2(Number(input.amount) || 0);
  return {
    id: input.id || uid(),
    date: input.date || todayISO(),
    merchant: String(input.merchant || '').trim(),
    amount,
    currency: input.currency || 'USD',
    categoryId: input.categoryId || null,
    paymentMethod: input.paymentMethod || null,
    notes: String(input.notes || '').trim(),
    items: Array.isArray(input.items) ? input.items : [],
    tax: input.tax == null ? null : round2(Number(input.tax)),
    receiptPath: input.receiptPath || null,
    receiptMime: input.receiptMime || null,
    receiptName: input.receiptName || null,
    ocr: input.ocr || null,
    reportId: input.reportId || null,
    reconciled: !!input.reconciled,
    reconciledAt: input.reconciledAt || null,
    statementLineId: input.statementLineId || null,
    createdAt: input.createdAt || now,
    updatedAt: now,
  };
}

export class Store extends EventTarget {
  constructor(getSdk = () => workspace) {
    super();
    this.getSdk = getSdk;
    this.settings = { ...DEFAULT_SETTINGS };
    this.categories = DEFAULT_CATEGORIES.map((c) => ({ ...c }));
    this.reports = [];
    this.months = [];
    this.user = null;
    this.ready = false;
    this._months = new Map();
    this._statements = null;
    this._queues = new Map();
    this._loading = new Map();
  }

  get sdk() { return this.getSdk(); }

  emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent('change', { detail: { type, ...detail } }));
  }

  /* ------------------------------------------------------------ boot */

  async init() {
    const { kv, auth } = this.sdk;
    const [user, settings, categories, months, reports] = await Promise.all([
      Promise.resolve().then(() => auth.getUser()).catch(() => null),
      kv.get(KV_KEYS.settings),
      kv.get(KV_KEYS.categories),
      kv.get(KV_KEYS.months),
      this._readJson(REPORTS_PATH, []),
    ]);
    this.user = user;
    this.settings = { ...DEFAULT_SETTINGS, ...(parseValue(settings, null) || {}) };
    const cats = parseValue(categories, null);
    this.categories = Array.isArray(cats) && cats.length ? cats : DEFAULT_CATEGORIES.map((c) => ({ ...c }));
    this.reports = Array.isArray(reports) ? reports : [];
    this.months = (parseValue(months, []) || []).slice().sort().reverse();
    this.ready = true;
    return this;
  }

  /* ------------------------------------------------------------ low-level io */

  async _kvSet(key, value) {
    await this.sdk.kv.set(key, value);
  }

  /** Serialise writes per path: the next write waits for the previous. */
  _enqueue(path, task) {
    const prev = this._queues.get(path) || Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    this._queues.set(path, next);
    const clear = () => { if (this._queues.get(path) === next) this._queues.delete(path); };
    next.then(clear, clear);
    return next;
  }

  async _readJson(path, fallback) {
    try {
      const blob = await this.sdk.fs.read(path);
      const text = typeof blob === 'string' ? blob : await blob.text();
      if (!text.trim()) return fallback;
      return JSON.parse(text);
    } catch {
      return fallback;
    }
  }

  _writeJson(path, data) {
    return this._enqueue(path, () => this.sdk.fs.write(path, JSON.stringify(data), { createMissingParents: true, overwrite: true }));
  }

  /* ------------------------------------------------------------ settings */

  async updateSettings(patch) {
    this.settings = { ...this.settings, ...patch };
    await this._kvSet(KV_KEYS.settings, this.settings);
    this.emit('settings');
    return this.settings;
  }

  /* ------------------------------------------------------------ categories */

  category(id) {
    return this.categories.find((c) => c.id === id) || null;
  }

  async addCategory({ name, icon = 'tag', slot = 1 }) {
    const cat = { id: uid(), name: String(name).trim(), icon, slot };
    this.categories = [...this.categories, cat];
    await this._kvSet(KV_KEYS.categories, this.categories);
    this.emit('categories');
    return cat;
  }

  async updateCategory(id, patch) {
    this.categories = this.categories.map((c) => (c.id === id ? { ...c, ...patch, id } : c));
    await this._kvSet(KV_KEYS.categories, this.categories);
    this.emit('categories');
  }

  /** Remove a category; expenses that used it fall back to uncategorised. */
  async deleteCategory(id) {
    this.categories = this.categories.filter((c) => c.id !== id);
    await this._kvSet(KV_KEYS.categories, this.categories);
    await this.loadAll();
    for (const key of this.months) {
      const list = this._months.get(key) || [];
      if (!list.some((e) => e.categoryId === id)) continue;
      await this._mutateMonth(key, (cur) => cur.map((e) => (e.categoryId === id ? { ...e, categoryId: null } : e)));
    }
    this.emit('categories');
  }

  /* ------------------------------------------------------------ expenses */

  /**
   * Load a month file once. Concurrent callers share the same read, and a
   * read that finishes after something else already filled the cache (an
   * import, a write) must not replace the newer data with its stale result.
   */
  loadMonth(key) {
    if (this._months.has(key)) return Promise.resolve(this._months.get(key));
    const slot = `month:${key}`;
    if (!this._loading.has(slot)) {
      const p = this._readJson(monthPath(key), []).then((list) => {
        if (!this._months.has(key)) this._months.set(key, Array.isArray(list) ? list : []);
        return this._months.get(key);
      }).finally(() => this._loading.delete(slot));
      this._loading.set(slot, p);
    }
    return this._loading.get(slot);
  }

  async loadAll() {
    await Promise.all(this.months.map((k) => this.loadMonth(k)));
    return this.allExpenses();
  }

  /** Every loaded expense, newest first. Call loadAll() first for completeness. */
  allExpenses() {
    const out = [];
    for (const key of this.months) out.push(...(this._months.get(key) || []));
    return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.createdAt - a.createdAt));
  }

  getExpense(id) {
    for (const list of this._months.values()) {
      const hit = list.find((e) => e.id === id);
      if (hit) return hit;
    }
    return null;
  }

  async _ensureMonth(key) {
    if (this.months.includes(key)) return;
    const months = [...this.months, key].sort().reverse();
    await this._kvSet(KV_KEYS.months, months);
    this.months = months;
  }

  /**
   * Read-modify-write one month file inside its queue, so two edits that
   * arrive together both see the other's result instead of the same stale
   * list. `fn` gets the current list and returns the next one.
   */
  _mutateMonth(key, fn) {
    return this._enqueue(monthPath(key), async () => {
      const list = await this.loadMonth(key);
      const next = fn(list);
      await this.sdk.fs.write(monthPath(key), JSON.stringify(next), { createMissingParents: true, overwrite: true });
      this._months.set(key, next);
      return next;
    });
  }

  addExpense(data) {
    return this._enqueue(BOOK_EDITS, async () => {
      const report = this._requireDraft(data.reportId);
      const exp = normalizeExpense({ ...data, date: data.date || reportDay(report) });
      const key = monthKey(exp.date);
      await this._ensureMonth(key);
      await this._mutateMonth(key, (list) => [exp, ...list]);
      this.emit('expenses', { id: exp.id });
      return exp;
    });
  }

  updateExpense(id, patch) {
    return this._enqueue(BOOK_EDITS, () => this._updateExpense(id, patch));
  }

  async _updateExpense(id, patch) {
    const current = this.getExpense(id) || (await this.loadAll(), this.getExpense(id));
    if (!current) throw new Error('Expense not found');
    if (Object.keys(patch).some((key) => !RECONCILIATION_FIELDS.has(key))) {
      this._requireDraft(current.reportId);
      if (Object.hasOwn(patch, 'reportId')) this._requireDraft(patch.reportId);
    }
    const previousReceipt = current.receiptPath;
    const next = normalizeExpense({ ...current, ...patch, id, createdAt: current.createdAt });
    const booking = this.report(current.reportId)?.event?.bookings.find(({invoice}) => invoice?.expenseId === id);
    if (booking) {
      if (next.reportId !== current.reportId || next.currency !== current.currency) {
        throw Error('Unlink the invoice from its booking before changing its report or currency.');
      }
      eventCents(next.amount, booking.currency);
    }
    const invalidatedMatch = current.statementLineId && ['amount', 'currency', 'date'].some((key) => next[key] !== current[key]);
    if (invalidatedMatch) Object.assign(next, { reconciled: false, reconciledAt: null, statementLineId: null });
    const fromKey = monthKey(current.date), toKey = monthKey(next.date);
    if (fromKey === toKey) {
      await this._mutateMonth(fromKey, (list) => list.map((e) => e.id === id ? next : e));
    } else {
      await this._ensureMonth(toKey);
      await this._mutateMonth(toKey, (list) => [next, ...list]);
      try {
        await this._mutateMonth(fromKey, (list) => list.filter((e) => e.id !== id));
      } catch (error) {
        await this._mutateMonth(toKey, (list) => list.filter((e) => e.id !== id));
        throw error;
      }
    }
    if (invalidatedMatch) await this._detachLine(current.statementLineId);
    if (previousReceipt && previousReceipt !== next.receiptPath) await this.deleteReceipt(previousReceipt);
    this.emit('expenses', { id });
    return next;
  }

  deleteExpense(id) {
    return this._enqueue(BOOK_EDITS, () => this._deleteExpense(id));
  }

  async _deleteExpense(id) {
    const current = this.getExpense(id) || (await this.loadAll(), this.getExpense(id));
    if (!current) return;
    this._requireDraft(current.reportId);
    this._requireUnlinkedInvoice(current);
    const key = monthKey(current.date);
    await this._mutateMonth(key, (list) => list.filter((e) => e.id !== id));
    if (current.statementLineId) await this.unmatchLine(current.statementLineId, { silent: true });
    if (current.receiptPath) this.deleteReceipt(current.receiptPath).catch(() => {});
    this.emit('expenses', { id, deleted: true });
  }

  /* ------------------------------------------------------------ receipts */

  async saveReceipt(expenseId, file) {
    const ext = extensionFor(file.type, file.name);
    const path = `${RECEIPTS_DIR}/${expenseId}.${uid()}.${ext}`;
    await this.sdk.fs.write(path, file, { createMissingParents: true, overwrite: true });
    return { receiptPath: path, receiptMime: file.type || null, receiptName: file.name || `receipt.${ext}` };
  }

  async readReceipt(path) {
    return this.sdk.fs.read(path);
  }

  async deleteReceipt(path) {
    if (this.reports.some((report) => [...(report.revisions || []), report.settlement].some((revision) =>
      revision?.expenses.some((expense) => expense.receiptPath === path)))) return;
    if ((await this.loadAll()).some((expense) => expense.receiptPath === path)) return;
    try { await this.sdk.fs.delete(path); } catch { /* already gone */ }
  }

  /* ------------------------------------------------------------ reports */

  report(id) {
    return this.reports.find((r) => r.id === id) || null;
  }

  _requireDraft(id) {
    if (!id) return null;
    const report = this.report(id);
    if (!report) throw Error('Report not found');
    if (!isEditable(report)) throw Error('This report is locked. Open a draft correction to make changes.');
    return report;
  }

  async _saveReports(reports) {
    await this._writeJson(REPORTS_PATH, reports);
    this.reports = reports;
    this.emit('reports');
  }

  _requireUnlinkedInvoice(expense) {
    if (this.report(expense.reportId)?.event?.bookings.some(({invoice}) => invoice?.expenseId === expense.id)) {
      throw Error('Unlink the invoice from its booking first.');
    }
  }

  createReport({ title, notes = '', location, timeZone, event }) {
    return this._enqueue(BOOK_EDITS, async () => {
      const now = Date.now();
      const report = {
        id: uid(), title: String(title || '').trim() || 'Untitled report', notes, status: 'draft',
        ...reportLocation(location, timeZone), revision: 1, revisions: [], settlement: null,
        submittedAt: null, approvedAt: null, reimbursedAt: null, createdAt: now, updatedAt: now,
      };
      if (event) report.event = { ...eventDates(event.startDate, event.endDate), bookings: [] };
      await this._saveReports([report, ...this.reports]);
      return report;
    });
  }

  updateReport(id, patch) {
    return this._enqueue(BOOK_EDITS, async () => {
      const report = this._requireDraft(id);
      const { title, notes, location, timeZone } = { ...report, ...patch };
      const next = { ...report, title, notes, ...reportLocation(location, timeZone), updatedAt: Date.now() };
      if (report.event && patch.event) {
        const dates = eventDates(patch.event.startDate, patch.event.endDate);
        if (report.event.bookings.some(({date}) => date < dates.startDate || date > dates.endDate)) {
          throw Error('Keep the event dates wide enough for its bookings.');
        }
        next.event = { ...report.event, ...dates };
      }
      await this._saveReports(this.reports.map((r) => r.id === id ? next : r));
      return next;
    });
  }

  async _saveEventBookings(report, bookings) {
    const next = { ...report, event: { ...report.event, bookings }, updatedAt: Date.now() };
    await this._saveReports(this.reports.map((r) => r.id === report.id ? next : r));
    return next;
  }

  _eventBooking(report, id) {
    const booking = report?.event?.bookings.find((entry) => entry.id === id);
    if (!booking) throw Error('Booking not found.');
    return booking;
  }

  saveBooking(reportId, id, input) {
    return this._enqueue(BOOK_EDITS, async () => {
      const report = this._requireDraft(reportId);
      const event = report?.event;
      if (!event) throw Error('Event not found.');
      const booking = newBooking(input, event, id ? this._eventBooking(report, id) : null);
      return this._saveEventBookings(report, id ? event.bookings.map((row) => row.id === id ? booking : row)
        : [...event.bookings, booking]);
    });
  }

  linkEventInvoice(reportId, id, expenseId, reference) {
    return this._enqueue(BOOK_EDITS, async () => {
      const report = this._requireDraft(reportId);
      const booking = this._eventBooking(report, id);
      if (!expenseId && booking.payments.some(({kind}) => kind === 'balance')) {
        throw Error('This booking has a balance payment. Keep its final invoice linked.');
      }
      if (expenseId && report.event.bookings.some((row) => row.id !== id && row.invoice?.expenseId === expenseId)) {
        throw Error('This invoice already belongs to another booking.');
      }
      const expenses = expenseId && await this.loadAll();
      const invoice = expenseId ? eventInvoice(booking, expenses.find((row) => row.id === expenseId), reportId, reference) : null;
      return this._saveEventBookings(report, report.event.bookings.map((row) => row.id === id ? { ...row, invoice } : row));
    });
  }

  recordEventPayment(reportId, id, input) {
    return this._enqueue(BOOK_EDITS, async () => {
      const report = this.report(reportId);
      if (!report || !['draft', 'approved'].includes(report.status)) throw Error('Payment entry is locked for this report.');
      const booking = this._eventBooking(report, id);
      const payment = newEventPayment(input, booking);
      const prior = booking.payments.find(({reference}) => reference === payment.reference);
      if (prior) {
        if (prior.date === payment.date && prior.kind === payment.kind && prior.cents === payment.cents) return report;
        throw Error('This payment reference is already used.');
      }
      const next = { ...booking, payments: [...booking.payments, payment] };
      eventPayments(next);
      return this._saveEventBookings(report, report.event.bookings.map((row) => row.id === id ? next : row));
    });
  }

  transitionReport(id, to) {
    return this._enqueue(BOOK_EDITS, async () => {
      const report = this.report(id);
      if (!report) throw Error('Report not found');
      if (!canTransition(report.status, to)) throw Error(`Cannot move a ${report.status} report to ${to}`);
      const next = applyTransition(report, to);
      if (report.event && (to === 'submitted' || to === 'reimbursed')) {
        checkEventReady(report, await this.loadAll(), to === 'reimbursed');
      }
      if (to === 'reimbursed') next.settlement = settlementSnapshot(next, await this.loadAll(), this.categories);
      await this._saveReports(this.reports.map((r) => r.id === id ? next : r));
      return next;
    });
  }

  startCorrection(id, explanation) {
    return this._enqueue(BOOK_EDITS, async () => {
      const report = this.report(id);
      if (report?.status !== 'reimbursed') throw Error('Only a reimbursed report can start a correction.');
      const reason = String(explanation ?? '').trim();
      if (!reason || reason.length > 500) throw Error('Enter a reason for this correction.');
      const settled = report.settlement ?? settlementSnapshot(report, await this.loadAll(), this.categories);
      const next = {
        ...report, status: 'draft', revision: settled.revision + 1, settlement: null,
        revisions: [...(report.revisions || []), { ...settled, reason, correctedAt: Date.now() }],
        submittedAt: null, approvedAt: null, reimbursedAt: null, updatedAt: Date.now(),
      };
      await this._saveReports(this.reports.map((r) => r.id === id ? next : r));
      return next;
    });
  }

  /** Delete a report; its expenses go back to unreported. */
  deleteReport(id) {
    return this._enqueue(BOOK_EDITS, async () => {
      const report = this._requireDraft(id);
      if (report.revisions?.length) throw Error('This report has reimbursement history and cannot be deleted.');
      if (report.event?.bookings.some(({invoice, payments}) => invoice || payments.length)) {
        throw Error('Keep this report with its recorded invoices and payments.');
      }
      const affected = (await this.loadAll()).filter((e) => e.reportId === id).map((e) => e.id);
      await this._setReport(affected, null);
      await this._saveReports(this.reports.filter((r) => r.id !== id));
    });
  }

  /** Assign (or with null, unassign) expenses to a report, one write per month. */
  setReport(expenseIds, reportId) {
    return this._enqueue(BOOK_EDITS, () => this._setReport(expenseIds, reportId));
  }

  async _setReport(expenseIds, reportId) {
    const ids = new Set(expenseIds);
    if (!ids.size) return;
    this._requireDraft(reportId);
    const all = await this.loadAll();
    for (const expense of all) if (ids.has(expense.id)) {
      this._requireDraft(expense.reportId);
      if (expense.reportId !== reportId) this._requireUnlinkedInvoice(expense);
    }
    const now = Date.now();
    for (const key of this.months) {
      const list = this._months.get(key) || [];
      if (!list.some((e) => ids.has(e.id))) continue;
      await this._mutateMonth(key, (cur) => cur.map((e) => (ids.has(e.id) ? { ...e, reportId, updatedAt: now } : e)));
    }
    this.emit('expenses');
  }

  /* ------------------------------------------------------------ statements */

  loadStatements() {
    if (this._statements) return Promise.resolve(this._statements);
    const slot = 'statements';
    if (!this._loading.has(slot)) {
      const p = this._readJson(STATEMENTS_PATH, []).then((list) => {
        if (!this._statements) this._statements = Array.isArray(list) ? list : [];
        return this._statements;
      }).finally(() => this._loading.delete(slot));
      this._loading.set(slot, p);
    }
    return this._loading.get(slot);
  }

  async _saveStatements(list) {
    this._statements = list;
    await this._writeJson(STATEMENTS_PATH, list);
    this.emit('statements');
  }

  async addStatementLines(lines, { source = 'Statement' } = {}) {
    const existing = await this.loadStatements();
    const batchId = uid();
    const now = Date.now();
    const added = lines.map((l) => ({
      id: uid(), batchId, source, date: l.date, description: l.description || '',
      amount: round2(l.amount), currency: l.currency || this.settings.baseCurrency,
      matchedExpenseId: null, importedAt: now,
    }));
    await this._saveStatements([...added, ...existing]);
    return { batchId, added };
  }

  statementLine(id) {
    return (this._statements || []).find((l) => l.id === id) || null;
  }

  async matchLine(lineId, expenseId) {
    const lines = await this.loadStatements();
    const line = lines.find((l) => l.id === lineId);
    if (!line) throw new Error('Statement line not found');
    if (line.matchedExpenseId && line.matchedExpenseId !== expenseId) await this.unmatchLine(lineId);
    const exp = this.getExpense(expenseId) || (await this.loadAll(), this.getExpense(expenseId));
    if (!exp) throw new Error('Expense not found');
    if (exp.statementLineId && exp.statementLineId !== lineId) {
      await this._detachLine(exp.statementLineId);
    }
    await this.updateExpense(expenseId, { reconciled: true, reconciledAt: Date.now(), statementLineId: lineId });
    await this._saveStatements(this._statements.map((l) => (l.id === lineId ? { ...l, matchedExpenseId: expenseId } : l)));
  }

  async _detachLine(lineId) {
    const lines = await this.loadStatements();
    if (!lines.some((l) => l.id === lineId && l.matchedExpenseId)) return;
    await this._saveStatements(lines.map((l) => (l.id === lineId ? { ...l, matchedExpenseId: null } : l)));
  }

  async unmatchLine(lineId, { silent = false } = {}) {
    const lines = await this.loadStatements();
    const line = lines.find((l) => l.id === lineId);
    if (!line) return;
    const expId = line.matchedExpenseId;
    await this._saveStatements(lines.map((l) => (l.id === lineId ? { ...l, matchedExpenseId: null } : l)));
    if (expId && !silent) {
      const exp = this.getExpense(expId) || (await this.loadAll(), this.getExpense(expId));
      if (exp) await this.updateExpense(expId, { reconciled: false, reconciledAt: null, statementLineId: null });
    }
  }

  async deleteStatementLine(lineId) {
    const lines = await this.loadStatements();
    const line = lines.find((l) => l.id === lineId);
    if (!line) return;
    if (line.matchedExpenseId) await this.unmatchLine(lineId);
    await this._saveStatements((await this.loadStatements()).filter((l) => l.id !== lineId));
  }

  async deleteStatementBatch(batchId) {
    const lines = await this.loadStatements();
    for (const l of lines) if (l.batchId === batchId && l.matchedExpenseId) await this.unmatchLine(l.id);
    await this._saveStatements((await this.loadStatements()).filter((l) => l.batchId !== batchId));
  }

  /* ------------------------------------------------------------ export / import */

  exportAll() {
    return this._enqueue(BOOK_EDITS, async () => {
      await this.loadAll();
      const expenses = {};
      for (const key of this.months) expenses[key] = this._months.get(key) || [];
      return structuredClone({
        app: 'expenses',
        version: EXPORT_VERSION,
        exportedAt: new Date().toISOString(),
        settings: this.settings,
        categories: this.categories,
        reports: this.reports,
        expenses,
        statements: await this.loadStatements(),
      });
    });
  }

  /**
   * Replace everything with a dataset in export shape. Month files that are
   * not in the dataset are deleted so nothing lingers.
   */
  async importAll(data) {
    if (!data || data.app !== 'expenses') throw new Error('Not an Expenses export');
    validateEventBackup(data);
    const months = Object.keys(data.expenses || {}).sort().reverse();
    const stale = this.months.filter((k) => !months.includes(k));
    this.settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
    this.categories = Array.isArray(data.categories) && data.categories.length ? data.categories : DEFAULT_CATEGORIES.map((c) => ({ ...c }));
    this.reports = Array.isArray(data.reports) ? data.reports : [];
    this.months = months;
    this._months = new Map();
    this._statements = Array.isArray(data.statements) ? data.statements : [];

    await Promise.all([
      this._kvSet(KV_KEYS.settings, this.settings),
      this._kvSet(KV_KEYS.categories, this.categories),
      this._kvSet(KV_KEYS.months, this.months),
      this._writeJson(REPORTS_PATH, this.reports),
      ...months.map((k) => {
        const list = (data.expenses[k] || []).map((e) => normalizeExpense(e, e.updatedAt || Date.now()));
        this._months.set(k, list);
        return this._writeJson(monthPath(k), list);
      }),
      this._writeJson(STATEMENTS_PATH, this._statements),
      ...stale.map((k) => this.sdk.fs.delete(monthPath(k)).catch(() => {})),
    ]);
    this.emit('import');
  }

  /** Everything gone, including receipt files. */
  async wipeAll({ keepSettings = {} } = {}) {
    await this.importAll({
      app: 'expenses', version: EXPORT_VERSION,
      settings: { ...DEFAULT_SETTINGS, theme: this.settings.theme, baseCurrency: this.settings.baseCurrency, ...keepSettings },
      categories: DEFAULT_CATEGORIES.map((c) => ({ ...c })),
      reports: [], expenses: {}, statements: [],
    });
    await this.sdk.fs.delete(RECEIPTS_DIR).catch(() => {});
  }
}

export const store = new Store();
