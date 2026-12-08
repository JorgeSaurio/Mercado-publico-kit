/** Official API base URL (v1). */
export const MP_BASE_URL = 'https://api.mercadopublico.cl/servicios/v1/publico';

/** Official daily request limit per ticket (cannot be changed, per ChileCompra). */
export const MP_DAILY_LIMIT = 10_000;

/**
 * Values accepted by the `estado` query parameter for tenders (sent to the API as-is).
 * `activas` = every tender published as of the query date.
 */
export const TENDER_STATUSES = [
  'activas',
  'publicada',
  'cerrada',
  'desierta',
  'adjudicada',
  'revocada',
  'suspendida',
  'todos',
] as const;
export type TenderStatus = (typeof TENDER_STATUSES)[number];

/**
 * Values accepted by the `estado` query parameter for purchase orders (sent to the API as-is).
 * Note: some are misspelled in the official documentation and the API expects them that way.
 */
export const PURCHASE_ORDER_STATUSES = [
  'enviadaproveedor',
  'aceptada',
  'cancelada',
  'recepcionconforme',
  'pendienterecepcion',
  'recepcionaceptadacialmente',
  'recepecionconformeincompleta',
  'todos',
] as const;
export type PurchaseOrderStatus = (typeof PURCHASE_ORDER_STATUSES)[number];

/** Numeric status codes the API returns for tenders. */
export const TENDER_STATUS_CODES: Record<number, string> = {
  5: 'Published',
  6: 'Closed',
  7: 'Void',
  8: 'Awarded',
  18: 'Revoked',
  19: 'Suspended',
};

/** Numeric status codes the API returns for purchase orders. */
export const PURCHASE_ORDER_STATUS_CODES: Record<number, string> = {
  4: 'Sent to supplier',
  5: 'In progress',
  6: 'Accepted',
  9: 'Cancelled',
  12: 'Received',
  13: 'Pending receipt',
  14: 'Partially received',
  15: 'Received incomplete',
};

/** Human-readable labels for the query statuses. */
export const TENDER_STATUS_LABELS: Record<TenderStatus, string> = {
  activas: 'Active',
  publicada: 'Published',
  cerrada: 'Closed',
  desierta: 'Void',
  adjudicada: 'Awarded',
  revocada: 'Revoked',
  suspendida: 'Suspended',
  todos: 'All',
};

export const PURCHASE_ORDER_STATUS_LABELS: Record<PurchaseOrderStatus, string> = {
  enviadaproveedor: 'Sent to supplier',
  aceptada: 'Accepted',
  cancelada: 'Cancelled',
  recepcionconforme: 'Received',
  pendienterecepcion: 'Pending receipt',
  recepcionaceptadacialmente: 'Partially received',
  recepecionconformeincompleta: 'Received incomplete',
  todos: 'All',
};

/** Most common tender types (`Tipo` / `CodigoTipo` field). UTM is a Chilean monthly tax unit. */
export const TENDER_TYPES: Record<string, string> = {
  L1: 'Public tender < 100 UTM',
  LE: 'Public tender 100–1,000 UTM',
  LP: 'Public tender 1,000–2,000 UTM',
  LQ: 'Public tender 2,000–5,000 UTM',
  LR: 'Public tender > 5,000 UTM',
  LS: 'Public tender for specialized personal services',
  E2: 'Private tender < 100 UTM',
  CO: 'Private tender 100–1,000 UTM',
  B2: 'Private tender 1,000–2,000 UTM',
  H2: 'Private tender 2,000–5,000 UTM',
  I2: 'Private tender > 5,000 UTM',
  O1: 'Public works tender',
  O2: 'Private works tender',
};
