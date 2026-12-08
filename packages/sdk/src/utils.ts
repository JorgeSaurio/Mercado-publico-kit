import type { DateInput } from './types.js';

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Converts a date to the `ddmmyyyy` format the API requires.
 * Accepts a `Date`, `'YYYY-MM-DD'` or an already formatted `'ddmmyyyy'`.
 * `Date` objects are read in the local time zone of the running code.
 */
export function formatMpDate(date: DateInput): string {
  if (date instanceof Date) {
    if (Number.isNaN(date.getTime())) throw new RangeError('Invalid date');
    return `${pad(date.getDate())}${pad(date.getMonth() + 1)}${date.getFullYear()}`;
  }
  const s = date.trim();
  if (/^\d{8}$/.test(s)) {
    validateParts(+s.slice(4), +s.slice(2, 4), +s.slice(0, 2));
    return s;
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (iso) {
    const [, y, m, d] = iso;
    validateParts(+y, +m, +d);
    return `${d}${m}${y}`;
  }
  throw new RangeError(`Unrecognized date format: "${date}". Use YYYY-MM-DD or ddmmyyyy.`);
}

function validateParts(y: number, m: number, d: number) {
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
    throw new RangeError(`Nonexistent date: ${y}-${pad(m)}-${pad(d)}`);
  }
}

/** Today's date in continental Chile, as 'YYYY-MM-DD'. */
export function todayInChile(now: Date = new Date()): string {
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** Strips a RUT (Chilean tax ID) down to digits and an uppercase K: '76.123.456-k' → '76123456K'. */
export function cleanRut(rut: string): string {
  return rut.replace(/[^0-9kK]/g, '').toUpperCase();
}

/** Computes the check digit (modulo 11) of a RUT body. */
export function computeRutCheckDigit(body: string | number): string {
  const digits = String(body).replace(/\D/g, '');
  let sum = 0;
  let mult = 2;
  for (let i = digits.length - 1; i >= 0; i--) {
    sum += Number(digits[i]) * mult;
    mult = mult === 7 ? 2 : mult + 1;
  }
  const res = 11 - (sum % 11);
  return res === 11 ? '0' : res === 10 ? 'K' : String(res);
}

/** Validates a Chilean RUT in any format. */
export function isValidRut(rut: string): boolean {
  const clean = cleanRut(rut);
  if (!/^\d{7,8}[0-9K]$/.test(clean)) return false;
  return computeRutCheckDigit(clean.slice(0, -1)) === clean.slice(-1);
}

/**
 * Formats a RUT with dots and a dash, as `BuscarProveedor` requires:
 * '761234567' → '76.123.456-7'.
 */
export function formatRut(rut: string): string {
  const clean = cleanRut(rut);
  if (clean.length < 2) return clean;
  const body = clean.slice(0, -1).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${body}-${clean.slice(-1)}`;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
