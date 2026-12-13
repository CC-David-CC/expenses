import { round2 } from './util.js';
import { CURRENCY_CODES } from './currencies.js';

const fmtCache = new Map();

export function formatMoney(amount, currency = 'USD', { compact = false, signed = false } = {}) {
  const n = Number(amount) || 0;
  const key = `${currency}|${compact}`;
  let fmt = fmtCache.get(key);
  if (!fmt) {
    try {
      fmt = new Intl.NumberFormat(undefined, {
        style: 'currency', currency,
        notation: compact ? 'compact' : 'standard',
        maximumFractionDigits: compact ? 1 : 2,
      });
    } catch {
      fmt = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      fmt = { format: (v) => `${currency} ${fmt.format(v)}` };
    }
    fmtCache.set(key, fmt);
  }
  const out = fmt.format(Math.abs(n));
  if (n < 0) return `-${out}`;
  return signed && n > 0 ? `+${out}` : out;
}

/**
 * Parse a human-written amount: "1,234.56", "1.234,56", "$ 12", "(12.34)",
 * "12.34-", "-12.34", "EUR 40". Returns a number or null when nothing numeric.
 */
export function parseAmount(input) {
  if (typeof input === 'number') return Number.isFinite(input) ? round2(input) : null;
  let s = String(input ?? '').trim();
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1).trim(); }
  if (/-\s*$/.test(s)) { negative = true; s = s.replace(/-\s*$/, ''); }
  // A minus anywhere before the first digit ("-$12", "$-12", "USD -12")
  if (/^[^\d]*-/.test(s)) negative = true;
  s = s.replace(/[^\d.,]/g, '');
  if (!s) return null;

  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  if (lastDot !== -1 && lastComma !== -1) {
    // Whichever separator comes last is the decimal mark.
    if (lastComma > lastDot) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (lastComma !== -1) {
    const commas = (s.match(/,/g) || []).length;
    const after = s.length - lastComma - 1;
    // One comma followed by one or two digits is a decimal mark ("12,5", "12,34");
    // anything else is a thousands separator ("1,234", "1,234,567").
    if (commas === 1 && after > 0 && after < 3) s = s.replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (lastDot !== -1) {
    const dots = (s.match(/\./g) || []).length;
    if (dots > 1) s = s.replace(/\.(?=.*\.)/g, '');
  }
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return round2(negative ? -n : n);
}

// Unlike OCR hints, a pasted amount must carry an exact currency token.
// A shared sign is compatible with several explicit menu selections.
const currencyMarks = new Map(Object.entries({
  '$': 'USD CAD AUD NZD HKD SGD MXN ARS CLP', '¥': 'JPY CNY', KR: 'SEK DKK NOK',
  'US$': 'USD', 'CA$': 'CAD', 'A$': 'AUD', 'AU$': 'AUD', 'NZ$': 'NZD',
  'HK$': 'HKD', 'SG$': 'SGD', 'S$': 'SGD', 'MX$': 'MXN', 'R$': 'BRL',
  '€': 'EUR', '£': 'GBP', 'CN¥': 'CNY', 'JP¥': 'JPY', '₹': 'INR', CC: 'XCC',
  '₩': 'KRW', '₺': 'TRY', ZŁ: 'PLN', KČ: 'CZK', FT: 'HUF', '₪': 'ILS',
  '₫': 'VND', '₦': 'NGN', '฿': 'THB', '₱': 'PHP', R: 'ZAR', RM: 'MYR', RP: 'IDR', 'E£': 'EGP',
}));

// Manual entry must validate the whole field. Statement imports use the more
// forgiving parseAmount above to interpret free-form bank statement columns.
export function parseExpenseAmount(input, currency) {
  let text = String(input ?? '').trim().replace(/−/g, '-');
  const accounting = /^\(.*\)$/.test(text);
  if (accounting) text = text.slice(1, -1).trim();

  // Accept one sign and a currency at either end, never between digits.
  const parts = /^([^\d.,]*)([\d.,](?:[\d., '’\u00a0\u202f]*[\d.,])?)([^\d.,]*)$/.exec(text);
  if (!parts) return null;
  const [, before, number, after] = parts;
  const signs = (before + after).match(/[+-]/g) || [];
  if (signs.length + Number(accounting) > 1) return null;
  const prefix = before.trim().replace(/^[+-]|[+-]$/g, '').trim();
  const suffix = after.trim().replace(/-$/, '').trim();
  if (prefix && suffix) return null;
  const unit = (prefix || suffix).toUpperCase();
  if (unit) {
    const codes = CURRENCY_CODES.has(unit) ? [unit] : currencyMarks.get(unit)?.split(' ');
    if (!codes || (currency && !codes.includes(currency))) return null;
  }

  // A final comma or point followed by one or two digits marks cents.
  // Validate groups before removing them, including Indian lakh grouping.
  const digits = number.replace(/[\u00a0\u202f]/g, ' ').replace(/’/g, "'");
  const decimal = /([.,])(\d{1,2})$/.exec(digits);
  const whole = decimal ? digits.slice(0, decimal.index) : digits;
  if (!whole && !decimal) return null;
  const group = whole.match(/\D/)?.[0];
  if (group) {
    if (group === decimal?.[1]) return null;
    // Avoid guessing whether a lone point and three trailing digits meant cents or thousands.
    if (group === '.' && !decimal && whole.indexOf('.') === whole.lastIndexOf('.')) return null;
    if (!/^[1-9]\d{0,2}([,.' ])\d{3}(?:\1\d{3})*$/.test(whole) &&
        !/^[1-9]\d?([, ])(?:\d{2}\1)+\d{3}$/.test(whole)) return null;
  }
  const units = whole.replace(/\D/g, '').replace(/^0+/, '') || '0';
  const fraction = (decimal?.[2] || '').padEnd(2, '0');
  const normalized = units + '.' + fraction;
  const amount = Number(normalized);
  if (!Number.isSafeInteger(Number(units + fraction)) || round2(amount).toFixed(2) !== normalized) return null;
  return accounting || signs[0] === '-' ? -amount : amount;
}

/** Currency-aware total of expenses: Map currency -> amount. */
export function totalsByCurrency(items, pick = (x) => x) {
  const map = new Map();
  for (const item of items) {
    const { amount, currency } = pick(item);
    map.set(currency, round2((map.get(currency) || 0) + (Number(amount) || 0)));
  }
  return map;
}

/** Render a totals map as "€120.00 + $40.00" style text, base currency first. */
export function formatTotals(map, baseCurrency) {
  if (!map || map.size === 0) return formatMoney(0, baseCurrency);
  const keys = [...map.keys()].sort((a, b) => (a === baseCurrency ? -1 : b === baseCurrency ? 1 : a.localeCompare(b)));
  return keys.map((k) => formatMoney(map.get(k), k)).join(' + ');
}
