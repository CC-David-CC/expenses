import { CURRENCIES } from '../lib/currencies.js';
import { bookingKinds, eventBalance, paymentKinds } from '../lib/events.js';
import { formatMoney, formatTotals } from '../lib/money.js';
import { isEditable, reportDay } from '../lib/reports.js';
import { store } from '../lib/store.js';
import { sectionHead } from '../ui/common.js';
import { el, field } from '../ui/dom.js';
import { openExpenseForm } from '../ui/expenseform.js';
import { openModal } from '../ui/modal.js';

const button = (label, onclick) => el('button.btn.btn-outline.btn-sm', { type: 'button', onclick }, label);
const input = (attrs) => el('input.input', attrs);
const options = (choices, value) => el('select.select', {}, choices.map(([key, label]) =>
  el('option', { value: key, selected: value === key }, label)));
const money = (cents, currency) => formatMoney(cents / 100, currency);

function eventForm(title, fields, action, submit) {
  const feedback = el('p.field-error', { role: 'alert' });
  const save = el('button.btn.btn-primary', { type: 'submit' }, action);
  const form = el('form', { onsubmit: async (event) => {
    event.preventDefault();
    save.disabled = true;
    try {
      await submit();
      modal.close();
    } catch (error) {
      feedback.textContent = error.message;
      save.disabled = false;
    }
  } }, fields, feedback,
  el('div.row.end', {}, button('Cancel', () => modal.close()), save));
  const modal = openModal({ title, content: form });
}

function bookingForm(report, booking) {
  const type = options(Object.entries(bookingKinds), booking?.kind);
  const date = input({ type: 'date', value: booking?.date ?? report.event.startDate,
    min: report.event.startDate, max: report.event.endDate, required: true });
  const service = input({ value: booking?.service, maxlength: 160, required: true });
  const provider = input({ value: booking?.provider, maxlength: 160, required: true });
  const reference = input({ value: booking?.reference, maxlength: 160, required: true });
  const currency = options(CURRENCIES.map(({ code }) => [code, code]), booking?.currency ?? store.settings.baseCurrency);
  const quote = input({ type: 'number', inputMode: 'decimal', min: 0, step: '0.01', required: true,
    value: booking ? booking.quotedCents / 100 : '' });
  const cancelled = input({ type: 'checkbox', checked: booking?.cancelled });
  eventForm(booking ? 'Edit booking' : 'Add booking', [
    el('div.field-row', {}, field('Booking type', type), field('Service date', date)),
    field('Service or resource', service), field('Provider', provider), field('Confirmation reference', reference),
    el('div.field-row', {}, field('Currency', currency), field('Agreed quote', quote)),
    booking && el('label.check-row', {}, cancelled, 'Cancelled'),
  ], 'Save booking', () => store.saveBooking(report.id, booking?.id, {
    kind: type.value, date: date.value, service: service.value, provider: provider.value,
    reference: reference.value, currency: currency.value, quote: quote.valueAsNumber, cancelled: cancelled.checked,
  }));
}

function invoiceForm(report, booking, expenses) {
  const taken = new Set(report.event.bookings.filter(({id}) => id !== booking.id).map(({invoice}) => invoice?.expenseId));
  const eligible = expenses.filter((expense) => expense.currency === booking.currency && !taken.has(expense.id));
  const invoice = options([['', 'No final invoice'], ...eligible.map((expense) => [expense.id,
    `${expense.merchant} · ${expense.date} · ${formatMoney(expense.amount, expense.currency)}`])], booking.invoice?.expenseId);
  const reference = input({ value: booking.invoice?.reference, maxlength: 160 });
  const update = () => { reference.disabled = !invoice.value; reference.required = !!invoice.value; };
  invoice.addEventListener('change', update);
  update();
  eventForm('Link final invoice', [field('Invoice expense', invoice), field('Invoice reference', reference)],
    'Save invoice link', () => store.linkEventInvoice(report.id, booking.id, invoice.value, reference.value));
}

function paymentForm(report, booking) {
  const choices = Object.entries(paymentKinds).filter(([key]) => key !== 'balance' || booking.invoice);
  const type = options(choices, booking.invoice ? 'balance' : 'deposit');
  const date = input({ type: 'date', value: reportDay(report), required: true });
  const amount = input({ type: 'number', inputMode: 'decimal', min: '0.01', step: '0.01', required: true });
  const reference = input({ maxlength: 160, required: true });
  eventForm('Record booking payment', [
    field('Payment type', type), field('Payment date', date), field(`Amount (${booking.currency})`, amount),
    field('Payment reference', reference),
  ], 'Save payment', () => store.recordEventPayment(report.id, booking.id, {
    kind: type.value, date: date.value, amount: amount.valueAsNumber, reference: reference.value,
  }));
}

const facts = (pairs) => el('dl.event-facts', {}, pairs.map(([label, value]) =>
  el('div', {}, el('dt', {}, label), el('dd', {}, value))));

export function eventBookings(report, expenses) {
  const editable = isEditable(report);
  const invoices = new Map(expenses.map((expense) => [expense.id, expense]));
  const totals = new Map();
  const rows = report.event.bookings.map((booking) => {
    const invoice = invoices.get(booking.invoice?.expenseId);
    const balance = eventBalance(booking, invoice);
    const line = { ...balance, quotedCents: booking.cancelled ? 0 : booking.quotedCents };
    const totalsByCode = totals.get(booking.currency) ?? {};
    for (const [key, cents] of Object.entries(line)) totalsByCode[key] = (totalsByCode[key] ?? 0) + cents;
    totals.set(booking.currency, totalsByCode);
    const waiting = !invoice && !booking.cancelled && booking.quotedCents > 0;
    return el('article.event-booking', { 'aria-label': booking.service },
      el('h3', {}, booking.service),
      el('p.quiet-note', {}, [bookingKinds[booking.kind], booking.provider, booking.date,
        booking.reference, booking.cancelled && 'Cancelled'].filter(Boolean).join(' · ')),
      facts([
        ['Quote', money(booking.quotedCents, booking.currency)],
        ['Invoice', invoice ? `${booking.invoice.reference} · ${money(balance.actualCents, booking.currency)}`
          : waiting ? 'Awaiting final invoice' : 'None'],
        ['Paid', money(balance.paidCents, booking.currency)],
        [balance.creditCents ? 'Refund due' : 'Balance due', waiting ? 'Pending invoice'
          : money(balance.creditCents || balance.dueCents, booking.currency)],
      ]),
      booking.payments.length > 0 && el('details', {}, el('summary', {}, 'Payment history'),
        el('ul', {}, booking.payments.map(({date, kind, cents, reference}) => el('li', {},
          `${date} · ${paymentKinds[kind]} · ${money(cents, booking.currency)} · ${reference}`)))),
      el('div.page-actions', {},
        editable && button('Edit booking', () => bookingForm(report, booking)),
        editable && button('Link final invoice', () => invoiceForm(report, booking, expenses)),
        (editable || report.status === 'approved') && button('Record payment', () => paymentForm(report, booking))));
  });
  const columns = [['Agreed quotes', 'quotedCents'], ['Actual invoice cost', 'actualCents'], ['Deposits paid', 'depositCents'],
    ['Net paid', 'paidCents'], ['Invoiced balance due', 'dueCents'], ['Refund due', 'creditCents']];
  const totalFacts = columns.map(([label, key]) => [label, formatTotals(
    new Map([...totals].map(([currency, sums]) => [currency, sums[key] / 100])), store.settings.baseCurrency)]);
  return el('section.card.event-bookings', {},
    sectionHead('Event bookings', editable && el('div.page-actions', {},
      button('Capture invoice expense', () => openExpenseForm({ prefill: { reportId: report.id } })),
      button('Add booking', () => bookingForm(report)))),
    el('p.quiet-note', {}, report.event.startDate === report.event.endDate ? report.event.startDate
      : `${report.event.startDate} to ${report.event.endDate}`),
    rows.length ? [facts(totalFacts), ...rows] : el('p.quiet-note', {}, 'No bookings recorded.'));
}
