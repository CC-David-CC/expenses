import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseAmount, parseExpenseAmount } from '../src/lib/money.js';
import { CURRENCIES } from '../src/lib/currencies.js';
import { Store, store } from '../src/lib/store.js';
import { openExpenseForm } from '../src/ui/expenseform.js';
import { closeAllModals } from '../src/ui/modal.js';
import { fakePuter } from './helpers/fake-puter.js';

describe('manual monetary fields', () => {
  it('keeps supported currency codes, including CodiCoin, before or after the value', () => {
    for (const { code } of CURRENCIES) {
      expect(parseExpenseAmount(code + ' 19.75')).toBe(19.75);
      expect(parseExpenseAmount('19,75 ' + code.toLowerCase())).toBe(19.75);
    }
  });

  it('requires exact codes and compatible marks for the chosen currency', () => {
    for (const { code } of CURRENCIES) {
      const wrong = code === 'USD' ? 'EUR' : 'USD';
      expect(parseExpenseAmount(code + ' 40', code)).toBe(40);
      expect(parseExpenseAmount('40 ' + code.toLowerCase(), wrong)).toBeNull();
      expect(parseExpenseAmount('40', code)).toBe(40);
    }
    for (const [unit, selected] of [
      ['$', 'USD'], ['$', 'CAD'], ['CA$', 'CAD'], ['A$', 'AUD'], ['R$', 'BRL'],
      ['€', 'EUR'], ['¥', 'JPY'], ['¥', 'CNY'], ['CN¥', 'CNY'], ['CC', 'XCC'],
      ['kr', 'NOK'], ['kr', 'SEK'], ['zł', 'PLN'], ['Kč', 'CZK'], ['₹', 'INR'],
    ]) expect(parseExpenseAmount(unit + ' 12,50', selected)).toBe(12.5);
    for (const [unit, selected] of [
      ['$', 'EUR'], ['US$', 'CAD'], ['CA$', 'USD'], ['R$', 'USD'], ['€', 'USD'],
      ['EUR', 'USD'], ['¥', 'XCC'], ['CN¥', 'JPY'], ['CC', 'USD'], ['kr', 'GBP'],
    ]) expect(parseExpenseAmount('12,50 ' + unit, selected)).toBeNull();
  });

  it('preserves decimal, grouping, accounting and sign conventions', () => {
    for (const [text, expected] of [
      [' 12 ', 12], ['$ 40', 40], ['0.00', 0], ['.5', .5], [',50', .5],
      ['12,5', 12.5], ['1,234', 1234], ['1,234.56', 1234.56], ['1.234,56 €', 1234.56],
      ['1.234.567,89', 1234567.89], ['1 234,50 Kč', 1234.5], ['CHF 1’234.05', 1234.05],
      ['1\u00a0234,50', 1234.5], ['12\u202f000.05', 12000.05], ['R$ 12,50', 12.5],
      ['₹12,34,567.89', 1234567.89], ['US$1,234.56', 1234.56], ['12,34 zł', 12.34],
      ['+12.34', 12.34], ['(12.34)', -12.34], ['12.34-', -12.34], ['USD -12.34', -12.34],
      ['−12.34', -12.34], ['$-12.34', -12.34], ['-$12.34', -12.34], ['12.34 CHF-', -12.34],
    ]) expect(parseExpenseAmount(text), text).toBe(expected);
  });

  it('rejects malformed input instead of joining digits or rounding excess precision', () => {
    for (const text of [
      '', '  ', 'oops', 'USD', '12x34', '1e3', '1$2', '1+2', '2/3', '12-34', '12 34',
      '1.2.3', '12,34,56', '1,,,234', 'a12', '1.2,3', '1,23.00', '1,234,56', '12,,,',
      '$12$', '--12', '(-1)', '12.3400', '0.001', '0,001', '1,23,456,78', '1.2.345,67',
      '90071992547409.92', '0x20', '2 USD CAD', '12%', '12:34', '12 500 25',
    ]) expect(parseExpenseAmount(text), text).toBeNull();
  });

  it('keeps statement-column parsing separate from manual entry', () => {
    expect(parseAmount('Debit $12.34')).toBe(12.34);
    expect(parseExpenseAmount('Debit $12.34')).toBeNull();
  });
});

describe('native expense entry', () => {
  let sdk;
  beforeEach(async () => {
    sdk = fakePuter();
    Object.assign(store, new Store(() => sdk));
    await store.init();
    document.querySelector('.toast-root')?.replaceChildren();
  });
  afterEach(() => {
    closeAllModals();
    document.querySelectorAll('.modal-root').forEach(root => root.remove());
    document.body.classList.remove('modal-open');
    vi.restoreAllMocks();
  });

  function entry(expense) {
    const onSaved = vi.fn();
    const { panel } = openExpenseForm({ expense, onSaved });
    const control = name => [...panel.querySelectorAll('label')].find(l => l.firstChild.textContent === name).control;
    return {
      onSaved, panel, merchant: control('Merchant'), amount: control('Amount'), tax: control('Tax'),
      submit: () => panel.querySelector('button[type="submit"]').click(),
    };
  }
  function invalid(field, message) {
    expect(document.activeElement === field, 'Focus should move to the first invalid field').toBe(true);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    const hint = document.getElementById(field.getAttribute('aria-describedby'));
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toContain(message);
  }

  it('keeps the draft and both invalid strings until corrected, then adds exactly once', async () => {
    const d = entry();
    d.merchant.value = 'Lilac Paper Studio';
    d.amount.value = '12x34';
    d.tax.value = 'oops';
    d.submit();
    invalid(d.amount, '12,50');
    expect(d.tax.getAttribute('aria-invalid')).toBe('true');
    expect(d.amount.value).toBe('12x34');
    expect(d.tax.value).toBe('oops');
    expect(d.panel.isConnected).toBe(true);
    d.amount.value = '1.234,56';
    d.submit();
    invalid(d.tax, 'leave it blank');
    expect(d.amount.getAttribute('aria-invalid')).toBe('false');
    expect(d.merchant.value).toBe('Lilac Paper Studio');
    expect(sdk._files.size).toBe(0);
    expect(d.onSaved).not.toHaveBeenCalled();
    d.tax.value = '1,25';
    d.submit();
    await vi.waitFor(() => expect(d.onSaved).toHaveBeenCalledTimes(1));
    expect(store.allExpenses()).toMatchObject([{ amount: 1234.56, tax: 1.25 }]);
    const notice = document.querySelector('.toast-root').textContent;
    expect(notice).toContain('Expense added. Save the project to keep it.');
    expect(notice).not.toContain('Expense saved');
  });

  it('preserves conflicting currency fields until the person corrects them explicitly', async () => {
    const d = entry();
    const currency = d.panel.querySelector('select[aria-label="Currency"]');
    expect(currency.value).toBe('USD');
    d.merchant.value = 'Lilac Paper Studio';
    d.amount.value = 'EUR 40';
    d.tax.value = '$1.25';
    d.submit();
    invalid(d.amount, 'Use USD or change Currency.');
    expect(currency.value).toBe('USD');
    expect(d.amount.value).toBe('EUR 40');
    currency.value = 'EUR';
    d.submit();
    invalid(d.tax, 'Use EUR or change Currency.');
    expect(d.amount.getAttribute('aria-invalid')).toBe('false');
    expect(d.tax.value).toBe('$1.25');
    expect(sdk._files.size).toBe(0);
    expect(d.onSaved).not.toHaveBeenCalled();
    d.tax.value = '1,25 €';
    d.submit();
    await vi.waitFor(() => expect(d.onSaved).toHaveBeenCalledTimes(1));
    expect(store.allExpenses()).toMatchObject([{ currency: 'EUR', amount: 40, tax: 1.25 }]);
  });

  it('maintains first-invalid focus order and still rejects zero and negative amounts', async () => {
    const d = entry();
    d.amount.value = '0';
    d.submit();
    invalid(d.merchant, 'Enter a merchant name');
    d.merchant.value = 'Practice';
    for (const text of ['0', '-5', '(12.34)']) {
      d.amount.value = text;
      d.submit();
      invalid(d.amount, 'greater than zero');
    }
    d.amount.value = '12.50';
    d.tax.value = '   ';
    d.submit();
    await vi.waitFor(() => expect(d.onSaved).toHaveBeenCalledTimes(1));
    expect(store.allExpenses()).toMatchObject([{ amount: 12.5, tax: null }]);
  });

  it('does not clear previously recorded tax on a typo, accepts explicit zero and identifies unsaved updates', async () => {
    const row = await store.addExpense({ merchant: 'Practice', date: '2024-04-16', amount: 16.25, tax: 1.25 });
    const d = entry(row);
    d.tax.value = '1e2';
    d.submit();
    invalid(d.tax, 'Enter tax');
    expect(store.getExpense(row.id).tax).toBe(1.25);
    expect(d.onSaved).not.toHaveBeenCalled();
    d.tax.value = '0';
    d.submit();
    await vi.waitFor(() => expect(d.onSaved).toHaveBeenCalledTimes(1));
    expect(store.getExpense(row.id).tax).toBe(0);
    expect(document.querySelector('.toast-root').textContent).toContain('Expense updated. Save the project to keep your changes.');
  });
});
