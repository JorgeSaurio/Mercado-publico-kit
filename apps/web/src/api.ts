import type { Company, PurchaseOrder, Tender } from '@mp/sdk';

/**
 * Frontend client. It talks ONLY to your backend (never to api.mercadopublico.cl),
 * so the ticket stays protected on the server.
 */
const BASE = `${(import.meta.env.VITE_API_URL ?? '').replace(/\/$/, '')}/api/v1`;

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function get<T>(path: string, params?: Record<string, string | number | undefined>): Promise<T> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== '') qs.set(k, String(v));
  const url = `${BASE}${path}${qs.size ? `?${qs}` : ''}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' } });
  } catch {
    throw new ApiError(0, 'No connection to the server. Check your internet connection.');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body.error ?? `Error ${res.status}`);
  return body as T;
}

export interface Page<T> {
  total: number;
  page: number;
  perPage: number;
  items: T[];
  meta: { fromCache: boolean; updatedAt: string; queryDate: string | null };
}

export type TenderSummary = Tender & { statusName: string };
export type PurchaseOrderSummary = PurchaseOrder & { statusName: string };

export interface SearchParams {
  date?: string;
  status?: string;
  buyer?: string;
  supplier?: string;
  q?: string;
  sort?: string;
  page?: number;
  perPage?: number;
}

export interface ServerStatus {
  mode: 'mock' | 'real';
  /** Public: only the percentage of the daily quota used (the detail requires the admin token). */
  quota: { percent: number };
}

export interface Health {
  ok: boolean;
  mode: 'mock' | 'real';
  /** The server has AI analysis enabled. */
  analysis?: boolean;
}

/** Output of the agents service (apps/agents/mp_agents/models.py: TenderAnalysis). */
export interface TenderAnalysis {
  summary: string;
  what_is_being_bought: string[];
  requirements_and_conditions: string[];
  key_dates: { milestone: string; date: string }[];
  risks_and_alerts: string[];
  questions_for_the_buyer: string[];
  complexity: 'low' | 'medium' | 'high';
  supplier_profile: string;
}

export interface AnalysisResponse {
  analysis: TenderAnalysis;
  provider: string;
  model: string;
  generated_at: string;
  fromCache: boolean;
}

export const api = {
  health: () => get<Health>('/health'),
  status: () => get<ServerStatus>('/status'),
  tenderAnalysis: (code: string) => get<AnalysisResponse>(`/tenders/${encodeURIComponent(code)}/analysis`),
  tenders: (p: SearchParams) => get<Page<TenderSummary>>('/tenders', { ...p }),
  tender: (code: string) => get<Tender>(`/tenders/${encodeURIComponent(code)}`),
  purchaseOrders: (p: SearchParams) => get<Page<PurchaseOrderSummary>>('/purchase-orders', { ...p }),
  purchaseOrder: (code: string) => get<PurchaseOrder>(`/purchase-orders/${encodeURIComponent(code)}`),
  supplier: (rut: string) => get<Company>(`/suppliers/${encodeURIComponent(rut)}`),
  buyers: (p: { q?: string; page?: number; perPage?: number }) => get<Page<Company>>('/buyers', p),
};
