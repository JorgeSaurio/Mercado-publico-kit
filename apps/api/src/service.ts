import {
  MercadoPublicoError,
  PURCHASE_ORDER_STATUS_CODES,
  QuotaExceededError,
  TENDER_STATUS_CODES,
  cleanRut,
  formatMpDate,
  todayInChile,
  type PurchaseOrder,
  type PurchaseOrderStatus,
  type Tender,
  type TenderStatus,
} from '@mp/sdk';
import { MemoryCache, type Cache, type CacheResult } from './cache.js';
import type { Repository, Stored } from './db.js';
import type { DataSource } from './source.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Cache policy: historical data does not change, today's does. */
export const TTL = {
  detail: 15 * MIN,
  todayList: 10 * MIN,
  historicalList: 12 * HOUR,
  active: 10 * MIN,
  buyers: 24 * HOUR,
  supplier: 24 * HOUR,
};

export interface Page<T> {
  total: number;
  page: number;
  perPage: number;
  items: T[];
  meta: { fromCache: boolean; updatedAt: string; queryDate: string | null };
}

export interface SearchFilters<S extends string> {
  date?: string; // YYYY-MM-DD
  status?: S;
  buyer?: string;
  supplier?: string;
  q?: string;
  page: number;
  perPage: number;
  sort?: 'closing_asc' | 'closing_desc' | 'name';
}

/** Normalizes text for accent- and case-insensitive searches. */
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Reusable Spanish collator (the data is in Spanish; creating one per comparison, as localeCompare does, is expensive). */
const collator = new Intl.Collator('es');

/** Maximum search terms evaluated (the rest are ignored): bounds the CPU per request. */
const MAX_TERMS = 8;
const termsOf = (q: string) => [...new Set(norm(q).split(/\s+/).filter(Boolean))].slice(0, MAX_TERMS);

/**
 * Normalized text of each list, computed once per cached list (not on every request):
 * with 20,000 tenders, normalizing everything on each search blocked the event loop for ~60 ms.
 * WeakMap: released only when the list leaves the cache.
 */
const normalizedTexts = new WeakMap<object, string[]>();
function filterByText<T>(items: T[], q: string, text: (item: T) => string): T[] {
  const terms = termsOf(q);
  if (!terms.length) return items;
  let texts = normalizedTexts.get(items);
  if (!texts) {
    texts = items.map((i) => norm(text(i)));
    normalizedTexts.set(items, texts);
  }
  const t = texts;
  return items.filter((_, i) => terms.every((term) => t[i]!.includes(term)));
}

function paginate<T>(items: T[], page: number, perPage: number) {
  const start = (page - 1) * perPage;
  return items.slice(start, start + perPage);
}

export type TenderSummary = Tender & { statusName: string };
export type PurchaseOrderSummary = PurchaseOrder & { statusName: string };

export interface ServiceOptions {
  /** Response cache (memory by default; Redis for several instances). */
  cache?: Cache;
  /** History in Postgres (optional): what is queried is stored and backs up the detail. */
  repo?: Repository;
}

/** Errors for which the stored history is worth serving: quota exhausted or a Mercado Público failure. */
function isSourceFailure(e: unknown) {
  if (e instanceof QuotaExceededError) return true;
  return e instanceof MercadoPublicoError && (e.status === undefined || e.status >= 500 || e.retryable === true);
}

export class MercadoPublicoService {
  readonly cache: Cache;
  /** RUT lookups (possibly a natural person) never leave this process's memory. */
  private readonly localCache = new MemoryCache(1_000, 5_000_000);
  private readonly repo?: Repository;
  private pendingWrites = new Set<Promise<void>>();

  constructor(private readonly source: DataSource, options: ServiceOptions = {}) {
    this.cache = options.cache ?? new MemoryCache();
    this.repo = options.repo;
  }

  /** Stores in Postgres without delaying the response; a database error does not affect the user. */
  private persist(write: (r: Repository) => Promise<void>) {
    if (!this.repo) return;
    const p = write(this.repo)
      .catch((e) => console.error(`[db] could not save: ${(e as Error)?.message ?? e}`))
      .finally(() => this.pendingWrites.delete(p));
    this.pendingWrites.add(p);
  }

  /** Waits for in-progress writes (to shut down without losing data, and for tests). */
  async waitForWrites() {
    await Promise.all([...this.pendingWrites]);
  }

  /** If the source failed, tries to serve the copy stored in Postgres; if there is none, re-throws. */
  private async withFallback<T>(
    query: () => Promise<CacheResult<T | null>>,
    fallback: (r: Repository) => Promise<Stored<T> | null>,
  ): Promise<CacheResult<T | null>> {
    try {
      return await query();
    } catch (e) {
      if (!this.repo || !isSourceFailure(e)) throw e;
      const s = await fallback(this.repo).catch(() => null);
      if (!s) throw e;
      return { value: s.value, fromCache: true, updatedAt: s.updatedAt };
    }
  }

  private listTtl(date?: string) {
    return !date || date >= todayInChile() ? TTL.todayList : TTL.historicalList;
  }

  // ─── Tenders ─────────────────────────────────────────────────────

  async searchTenders(f: SearchFilters<TenderStatus>): Promise<Page<TenderSummary>> {
    const onlyActive = f.status === 'activas' && !f.date && !f.buyer && !f.supplier;
    // No date = today: same key as date=<today>, so the same query is not paid for twice
    const key = onlyActive
      ? 'tender:active'
      : `tender:${f.date ?? todayInChile()}:${f.status ?? ''}:${f.buyer ?? ''}:${f.supplier ?? ''}`;
    const ttl = onlyActive ? TTL.active : this.listTtl(f.date);

    const { value, fromCache, updatedAt } = await this.cache.get(key, ttl, async () => {
      const r = onlyActive
        ? await this.source.activeTenders()
        : await this.source.listTenders({ date: f.date, status: f.status, buyerCode: f.buyer, supplierCode: f.supplier });
      this.persist((repo) => repo.saveTenders(r.Listado ?? []));
      return r;
    });

    // Filtering runs on the cached list (same reference across requests) and enrichment happens afterwards
    const base = f.q ? filterByText(value.Listado ?? [], f.q, (t) => `${t.CodigoExterno} ${t.Nombre}`) : (value.Listado ?? []);
    const items: TenderSummary[] = base.map((t) => ({
      ...t,
      statusName: TENDER_STATUS_CODES[t.CodigoEstado] ?? `Status ${t.CodigoEstado}`,
    }));

    const sort = f.sort ?? 'closing_asc';
    items.sort((a, b) => {
      if (sort === 'name') return collator.compare(a.Nombre, b.Nombre);
      // ISO dates: plain string comparison sorts correctly and is much cheaper than localeCompare
      const ca = a.FechaCierre ?? '9999';
      const cb = b.FechaCierre ?? '9999';
      const c = ca < cb ? -1 : ca > cb ? 1 : 0;
      return sort === 'closing_asc' ? c : -c;
    });

    return {
      total: items.length,
      page: f.page,
      perPage: f.perPage,
      items: paginate(items, f.page, f.perPage),
      meta: { fromCache, updatedAt: updatedAt.toISOString(), queryDate: f.date ?? null },
    };
  }

  async tender(code: string) {
    return this.withFallback(
      () =>
        this.cache.get(`tender:detail:${code}`, TTL.detail, async () => {
          const t = minimizeTender(await this.source.getTender(code));
          if (t) this.persist((repo) => repo.saveTenderDetail(tenderForHistory(t)));
          return t;
        }),
      (repo) => repo.tenderDetail(code),
    );
  }

  // ─── Purchase orders ─────────────────────────────────────────────

  async searchPurchaseOrders(f: SearchFilters<PurchaseOrderStatus>): Promise<Page<PurchaseOrderSummary>> {
    const key = `po:${f.date ?? todayInChile()}:${f.status ?? ''}:${f.buyer ?? ''}:${f.supplier ?? ''}`;
    const { value, fromCache, updatedAt } = await this.cache.get(key, this.listTtl(f.date), async () => {
      const r = await this.source.listPurchaseOrders({ date: f.date, status: f.status, buyerCode: f.buyer, supplierCode: f.supplier });
      this.persist((repo) => repo.savePurchaseOrders(r.Listado ?? []));
      return r;
    });

    const base = f.q ? filterByText(value.Listado ?? [], f.q, (o) => `${o.Codigo} ${o.Nombre}`) : (value.Listado ?? []);
    const items: PurchaseOrderSummary[] = base.map((o) => ({
      ...o,
      statusName: PURCHASE_ORDER_STATUS_CODES[o.CodigoEstado] ?? `Status ${o.CodigoEstado}`,
    }));
    if (f.sort === 'name') items.sort((a, b) => collator.compare(a.Nombre, b.Nombre));

    return {
      total: items.length,
      page: f.page,
      perPage: f.perPage,
      items: paginate(items, f.page, f.perPage),
      meta: { fromCache, updatedAt: updatedAt.toISOString(), queryDate: f.date ?? null },
    };
  }

  async purchaseOrder(code: string) {
    return this.withFallback(
      () =>
        this.cache.get(`po:detail:${code}`, TTL.detail, async () => {
          const o = minimizePurchaseOrder(await this.source.getPurchaseOrder(code));
          if (o) this.persist((repo) => repo.savePurchaseOrderDetail(purchaseOrderForHistory(o)));
          return o;
        }),
      (repo) => repo.purchaseOrderDetail(code),
    );
  }

  // ─── Companies ───────────────────────────────────────────────────

  async supplier(rut: string) {
    return this.localCache.get(`supplier:${cleanRut(rut)}`, TTL.supplier, () => this.source.findSupplier(rut));
  }

  async buyers(q: string | undefined, page: number, perPage: number) {
    const { value, fromCache, updatedAt } = await this.cache.get('buyers', TTL.buyers, async () => {
      const r = await this.source.listBuyers();
      this.persist((repo) => repo.saveBuyers(r));
      return r;
    });
    const items = (q ? filterByText(value, q, (c) => `${c.CodigoEmpresa} ${c.NombreEmpresa}`) : [...value]).sort((a, b) =>
      collator.compare(a.NombreEmpresa, b.NombreEmpresa),
    );
    return {
      total: items.length,
      page,
      perPage,
      items: paginate(items, page, perPage),
      meta: { fromCache, updatedAt: updatedAt.toISOString(), queryDate: null },
    };
  }

  async status() {
    const [quota, cache, db] = await Promise.all([
      this.source.syncQuota ? this.source.syncQuota() : this.source.quotaStatus(),
      this.cache.stats(),
      this.repo ? this.repo.available() : undefined,
    ]);
    return { quota, cache, ...(db === undefined ? {} : { db: { available: db } }) };
  }
}

// ─── Personal data minimization (Chilean Law 21.719, proportionality principle) ─────
//
// The official API returns contact data of officials and of suppliers' contact people
// (name, RUT, position, email, phone). The app does not use them and, besides, during a
// procurement process communication with the buyer must go through the platform (Q&A forum),
// not direct contact. They are removed before caching and responding.

const BUYER_PERSONAL_FIELDS = [
  'RutUsuario', 'CodigoUsuario', 'NombreUsuario', 'CargoUsuario',
  'NombreContacto', 'CargoContacto', 'FonoContacto', 'MailContacto',
] as const;
const TENDER_PERSONAL_FIELDS = [
  'NombreResponsablePago', 'EmailResponsablePago',
  'NombreResponsableContrato', 'EmailResponsableContrato', 'FonoResponsableContrato',
] as const;
const SUPPLIER_PERSONAL_FIELDS = ['NombreContacto', 'CargoContacto', 'FonoContacto', 'MailContacto'] as const;

function without<T extends object>(obj: T | undefined, fields: readonly string[]): T | undefined {
  if (!obj) return obj;
  const copy = { ...obj } as Record<string, unknown>;
  for (const f of fields) delete copy[f];
  return copy as T;
}

export function minimizeTender(t: Tender | null): Tender | null {
  if (!t) return t;
  const r = without(t, TENDER_PERSONAL_FIELDS)!;
  return { ...r, Comprador: without(t.Comprador, BUYER_PERSONAL_FIELDS) };
}

export function minimizePurchaseOrder(o: PurchaseOrder | null): PurchaseOrder | null {
  if (!o) return o;
  return {
    ...o,
    Comprador: without(o.Comprador, BUYER_PERSONAL_FIELDS),
    Proveedor: without(o.Proveedor, SUPPLIER_PERSONAL_FIELDS),
  };
}

// ─── Copy for the history (Postgres) ────────────────────────────────
//
// The live response shows the public record as ChileCompra publishes it (already without
// contacts). The copy kept for longer additionally drops the RUT and address of suppliers,
// who may be natural persons: for analysis the Mercado Público supplier code and name suffice.

export function tenderForHistory(t: Tender): Tender {
  if (!t.Items?.Listado) return t;
  return {
    ...t,
    Items: {
      ...t.Items,
      Listado: t.Items.Listado.map((it) =>
        it.Adjudicacion ? { ...it, Adjudicacion: without(it.Adjudicacion, ['RutProveedor']) ?? null } : it,
      ),
    },
  };
}

export function purchaseOrderForHistory(o: PurchaseOrder): PurchaseOrder {
  return { ...o, Proveedor: without(o.Proveedor, ['RutSucursal', 'Direccion']) };
}

/** Checks that a YYYY-MM-DD date exists (reuses the SDK validation). */
export function isValidDate(date: string) {
  try {
    formatMpDate(date);
    return true;
  } catch {
    return false;
  }
}
