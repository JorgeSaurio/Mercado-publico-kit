const LOCALE = 'en-US';
const clp = new Intl.NumberFormat(LOCALE, { style: 'currency', currency: 'CLP', maximumFractionDigits: 0 });
const num = new Intl.NumberFormat(LOCALE);

export function money(amount?: number | null, currency = 'CLP') {
  if (amount == null) return '—';
  if (currency === 'CLP') return clp.format(amount);
  try {
    return new Intl.NumberFormat(LOCALE, { style: 'currency', currency }).format(amount);
  } catch {
    return `${num.format(amount)} ${currency}`;
  }
}

export const number = (n?: number | null) => (n == null ? '—' : num.format(n));

/** API dates come without a time zone and are in Chile time: shown as they are (YYYY-MM-DD HH:MM). */
export function date(iso?: string | null, withTime = true) {
  if (!iso) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(iso);
  if (!m) return iso;
  const [, y, mo, d, h, mi] = m;
  return withTime && h ? `${y}-${mo}-${d} ${h}:${mi}` : `${y}-${mo}-${d}`;
}

/** Days left until a date (negative if it has passed). */
export function daysUntil(iso?: string | null) {
  if (!iso) return null;
  const target = new Date(iso.slice(0, 10) + 'T00:00:00');
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((target.getTime() - today.getTime()) / 86_400_000);
}

const long = new Intl.DateTimeFormat(LOCALE, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'America/Santiago' });
/** "Wednesday, November 19" in Chile time. */
export const longDate = (d = new Date()) => long.format(d);

export function ago(isoDate: string) {
  const sec = Math.round((Date.now() - new Date(isoDate).getTime()) / 1000);
  if (sec < 60) return 'just now';
  if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
  return `${Math.round(sec / 3600)} h ago`;
}

/**
 * Returns the URL only if it is https and belongs to mercadopublico.cl / chilecompra.cl.
 * Prevents `javascript:` or phishing links if the API (or a cache) returns a tampered value.
 */
export function safeOfficialUrl(url?: string | null): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    const domainOk = /(^|\.)(mercadopublico|chilecompra)\.cl$/i.test(u.hostname);
    return u.protocol === 'https:' && domainOk ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Public record URLs on mercadopublico.cl */
export const tenderPageUrl = (code: string) =>
  `https://www.mercadopublico.cl/Procurement/Modules/RFB/DetailsAcquisition.aspx?idlicitacion=${encodeURIComponent(code)}`;
export const purchaseOrderPageUrl = (code: string) =>
  `https://www.mercadopublico.cl/PurchaseOrder/Modules/PO/DetailsPurchaseOrder.aspx?codigoOC=${encodeURIComponent(code)}`;
