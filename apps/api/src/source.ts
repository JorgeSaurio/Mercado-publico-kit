import type { MercadoPublicoClient } from '@mp/sdk';

/** What the backend needs from a data source (the real client or sample data). */
export type DataSource = Pick<
  MercadoPublicoClient,
  | 'getTender'
  | 'listTenders'
  | 'activeTenders'
  | 'getPurchaseOrder'
  | 'listPurchaseOrders'
  | 'findSupplier'
  | 'listBuyers'
  | 'quotaStatus'
> &
  Partial<Pick<MercadoPublicoClient, 'syncQuota'>>;
