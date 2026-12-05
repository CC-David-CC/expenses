import { CURRENCY_CODES } from './currencies.js';
import { isValidISO } from './dates.js';
import { uid } from './util.js';

export const bookingKinds = { room: 'Room', meal: 'Meals', staff: 'Staff', transport: 'Transport', vendor: 'Vendor' };
export const paymentKinds = { deposit: 'Deposit', balance: 'Balance payment', refund: 'Refund' };

function day(value) {
  if (!isValidISO(value)) throw Error('Enter a valid date.');
  return value;
}

function text(value, label, limit = 160) {
  const result = String(value ?? '').trim();
  if (!result || result.length > limit) throw Error(`Enter ${label} of up to ${limit} characters.`);
  return result;
}

export function eventDates(startDate, endDate) {
  if (day(endDate) < day(startDate)) throw Error('End date must be on or after the start date.');
  return { startDate, endDate };
}

export function eventCents(value, currency, { zero = false } = {}) {
  const cents = Math.round(value * 100);
  if (!Number.isSafeInteger(cents) || cents / 100 !== value || cents < (zero ? 0 : 1) ||
      (['JPY', 'KRW', 'CLP', 'VND'].includes(currency) && cents % 100)) {
    throw Error('Enter an amount in the currency’s supported units.');
  }
  return cents;
}

export function newBooking(input, event, existing) {
  const { kind, currency, date, cancelled = false } = input;
  if (!Object.hasOwn(bookingKinds, kind)) throw Error('Choose a booking type.');
  if (!CURRENCY_CODES.has(currency)) throw Error('Choose a supported currency.');
  if (day(date) < event.startDate || date > event.endDate) throw Error('Choose a date within the event.');
  if (existing && currency !== existing.currency && (existing.invoice || existing.payments.length)) {
    throw Error('The recorded invoice and payments use the booking currency.');
  }
  return {
    id: existing?.id ?? uid(), kind, date, currency, cancelled,
    service: text(input.service, 'a service or resource'), provider: text(input.provider, 'a provider'),
    reference: text(input.reference, 'a booking confirmation reference'),
    quotedCents: eventCents(input.quote, currency, { zero: true }),
    invoice: existing?.invoice ?? null, payments: existing?.payments ?? [],
  };
}

export function newEventPayment(input, booking, id = uid()) {
  const { kind, date } = input;
  if (!Object.hasOwn(paymentKinds, kind)) throw Error('Choose a payment type.');
  if (kind === 'balance' && !booking.invoice) throw Error('Link the final invoice before recording a balance payment.');
  return {
    id, kind, date: day(date), cents: eventCents(input.amount, booking.currency),
    reference: text(input.reference, 'a payment or refund reference'),
  };
}

export function eventInvoice(booking, expense, reportId, invoiceReference) {
  if (!expense || expense.reportId !== reportId || expense.currency !== booking.currency) {
    throw Error('Choose an expense in this event report and the booking currency.');
  }
  eventCents(expense.amount, booking.currency);
  return { expenseId: expense.id, reference: text(invoiceReference, 'the final invoice reference') };
}

export function eventPayments(booking) {
  let depositCents = 0, paidCents = 0;
  for (const payment of booking.payments) {
    if (payment.kind === 'deposit') depositCents += payment.cents;
    paidCents += payment.kind === 'refund' ? -payment.cents : payment.cents;
    if (!Number.isSafeInteger(paidCents) || !Number.isSafeInteger(depositCents) || paidCents < 0) {
      throw Error('Refunds cannot exceed the payments already recorded.');
    }
  }
  return { depositCents, paidCents };
}

export function eventBalance(booking, invoice) {
  const payments = eventPayments(booking);
  const actualCents = invoice ? eventCents(invoice.amount, booking.currency) : 0;
  return { ...payments, actualCents, dueCents: Math.max(actualCents - payments.paidCents, 0),
    creditCents: invoice || booking.cancelled ? Math.max(payments.paidCents - actualCents, 0) : 0 };
}

export function checkEventReady(report, expenses, settled = false) {
  const { bookings } = report.event;
  const invoices = new Map(expenses.filter((expense) => expense.reportId === report.id).map((expense) => [expense.id, expense]));
  if (!bookings.length) throw Error('Add the event bookings before submitting.');
  for (const booking of bookings) {
    const invoice = invoices.get(booking.invoice?.expenseId);
    const balance = eventBalance(booking, invoice);
    if (booking.invoice && !invoices.delete(booking.invoice.expenseId)) throw Error('Reopen the linked invoice expense.');
    if (!invoice && (booking.quotedCents > 0 && !booking.cancelled || balance.paidCents > 0)) {
      throw Error('Link the final invoice or record the refund for each booking.');
    }
    if (balance.creditCents || settled && balance.dueCents) throw Error('Reconcile the booking payments before closing the report.');
  }
  if (invoices.size) throw Error('Link every expense in this report to its event booking.');
}

export function validateEventBackup(backup) {
  const live = Object.values(backup.expenses ?? {}).flat();
  for (const report of backup.reports ?? []) {
    const editions = [[report, live.filter((expense) => expense.reportId === report.id)],
      ...[...(report.revisions ?? []), report.settlement].filter(Boolean).map((snapshot) => [snapshot, snapshot.expenses])];
    for (const [record, expenses] of editions) {
      if (!Object.hasOwn(record, 'event')) continue;
      const event = record.event;
      if (!event || !Array.isArray(event.bookings)) throw Error('Invalid event bookings.');
      eventDates(event.startDate, event.endDate);
      const ids = new Set(), usedInvoices = new Set();
      for (const booking of event.bookings) {
        if (!booking?.id || ids.has(booking.id) || !Array.isArray(booking.payments) ||
            !Number.isSafeInteger(booking.quotedCents) || typeof booking.cancelled !== 'boolean') {
          throw Error('Invalid or duplicate event booking.');
        }
        ids.add(booking.id);
        newBooking({ ...booking, quote: booking.quotedCents / 100 }, event, booking);
        const paymentReferences = new Set();
        for (const payment of booking.payments) {
          if (!payment?.id || paymentReferences.has(payment.reference) || !Number.isSafeInteger(payment.cents)) {
            throw Error('Invalid or duplicate event payment.');
          }
          paymentReferences.add(payment.reference);
          newEventPayment({ ...payment, amount: payment.cents / 100 }, booking, payment.id);
        }
        eventPayments(booking);
        if (!booking.invoice) continue;
        if (usedInvoices.has(booking.invoice.expenseId)) throw Error('An invoice belongs to only one booking.');
        usedInvoices.add(booking.invoice.expenseId);
        eventInvoice(booking, expenses.find(({id}) => id === booking.invoice.expenseId), report.id, booking.invoice.reference);
      }
    }
  }
}
