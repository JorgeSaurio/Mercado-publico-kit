import { MP_BASE_URL, MP_DAILY_LIMIT } from './constants.js';
import type { PurchaseOrderStatus, TenderStatus } from './constants.js';
import { MercadoPublicoError, QuotaExceededError, ServiceUnavailableError, isTransientError } from './errors.js';
import type { CompaniesResponse, Company, ListFilters, ListResponse, PurchaseOrder, Tender } from './types.js';
import { formatMpDate, formatRut, isValidRut, sleep, todayInChile } from './utils.js';

export interface ClientOptions {
  /** Personal ticket issued by ChileCompra. Always keep it on the server. */
  ticket: string;
  baseUrl?: string;
  /** Minimum pause between consecutive requests (ms). Default 250. */
  minIntervalMs?: number;
  /** Maximum time per request (ms). Default 30 s (large lists are slow). */
  timeoutMs?: number;
  /** Retries on transient errors. Default 3. */
  retries?: number;
  /** Daily request limit the client allows itself. Default 10,000. */
  dailyLimit?: number;
  /** fetch implementation (useful for tests or environments without a global fetch). */
  fetch?: typeof fetch;
  /** Called after every real API request (for metrics/logs). */
  onRequest?: (info: { url: string; ms: number; ok: boolean; attempt: number }) => void;
  /**
   * Shared quota counter (e.g. Redis) so several instances using the same ticket do not
   * exceed the daily limit together. If it fails, the client keeps its local counter.
   */
  quotaStore?: QuotaStore;
  /** Maximum requests waiting in the queue; further ones fail immediately (503). Default 50. */
  maxQueue?: number;
  /**
   * Circuit breaker: after `failures` consecutive API outages (network, timeout, 5xx), stops calling
   * it for `pauseMs` and answers 503 without spending quota. Then lets ONE probe request through: if
   * it fails, reopens with twice the pause (up to `maxPauseMs`). Defaults: 5 failures, 30 s and 10 min.
   */
  circuit?: { failures?: number; pauseMs?: number; maxPauseMs?: number };
}

/** Daily counter shared between processes. `day` is 'YYYY-MM-DD' in Chile time. */
export interface QuotaStore {
  /** Adds one request to the day and returns the total used (including this one). */
  increment(day: string): Promise<number>;
  /** Total used in the day. */
  read(day: string): Promise<number>;
}

export interface QuotaStatus {
  day: string;
  used: number;
  limit: number;
  remaining: number;
}

/**
 * Client for the Mercado Público API.
 *
 * - Serializes every request (the API rejects simultaneous requests from the same ticket).
 * - Honors a minimum interval between calls.
 * - Retries transient errors with exponential backoff.
 * - Tracks the daily quota (resets with the day in Chile).
 */
export class MercadoPublicoClient {
  private readonly ticket: string;
  private readonly baseUrl: string;
  private readonly minIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly dailyLimit: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onRequest?: ClientOptions['onRequest'];
  private readonly quotaStore?: QuotaStore;

  private readonly maxQueue: number;
  private readonly circuitThreshold: number;
  private readonly circuitPauseMs: number;
  private readonly circuitMaxPauseMs: number;
  private consecutiveOpenings = 0;

  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;
  private lastRequest = 0;
  private quota = { day: todayInChile(), used: 0 };

  constructor(options: ClientOptions) {
    if (!options.ticket) {
      throw new Error('Missing Mercado Público ticket (request one at https://www.chilecompra.cl/api/).');
    }
    this.ticket = options.ticket;
    this.baseUrl = (options.baseUrl ?? MP_BASE_URL).replace(/\/$/, '');
    this.minIntervalMs = options.minIntervalMs ?? 250;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.retries = options.retries ?? 3;
    this.dailyLimit = options.dailyLimit ?? MP_DAILY_LIMIT;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.onRequest = options.onRequest;
    this.quotaStore = options.quotaStore;
    this.maxQueue = options.maxQueue ?? 50;
    this.circuitThreshold = options.circuit?.failures ?? 5;
    this.circuitPauseMs = options.circuit?.pauseMs ?? 30_000;
    this.circuitMaxPauseMs = Math.max(this.circuitPauseMs, options.circuit?.maxPauseMs ?? 10 * 60_000);
  }

  // ─── Tenders ─────────────────────────────────────────────────────

  /** Full detail of a tender by its code (e.g. '1509-5-L114'). Returns null if it does not exist. */
  async getTender(code: string): Promise<Tender | null> {
    const r = await this.get<ListResponse<Tender>>('licitaciones.json', { codigo: code });
    return r.Listado?.[0] ?? null;
  }

  /** List of tenders (basic information) by date, status, buyer or supplier. */
  async listTenders(filters: ListFilters<TenderStatus> = {}): Promise<ListResponse<Tender>> {
    return this.get('licitaciones.json', this.listParams(filters));
  }

  /** Every tender published as of today (large response: worth caching). */
  async activeTenders(): Promise<ListResponse<Tender>> {
    return this.get('licitaciones.json', { estado: 'activas' });
  }

  // ─── Purchase orders ─────────────────────────────────────────────

  /** Full detail of a purchase order by its code (e.g. '2097-241-SE14'). */
  async getPurchaseOrder(code: string): Promise<PurchaseOrder | null> {
    const r = await this.get<ListResponse<PurchaseOrder>>('ordenesdecompra.json', { codigo: code });
    return r.Listado?.[0] ?? null;
  }

  /** List of purchase orders. Without date or status, queries every order of the current day. */
  async listPurchaseOrders(filters: ListFilters<PurchaseOrderStatus> = {}): Promise<ListResponse<PurchaseOrder>> {
    const params = this.listParams(filters);
    if (!params.estado && !params.fecha) params.estado = 'todos';
    return this.get('ordenesdecompra.json', params);
  }

  // ─── Companies ───────────────────────────────────────────────────

  /**
   * Looks up the supplier code from a RUT (any format is accepted; it is sent with dots
   * and a dash as the API requires). Returns null if it is not registered.
   */
  async findSupplier(rut: string): Promise<Company | null> {
    // The RUT is left out of the message: it may belong to a natural person and messages reach the logs
    if (!isValidRut(rut)) throw new MercadoPublicoError('Invalid RUT', { status: 400 });
    const r = await this.get<CompaniesResponse>('Empresas/BuscarProveedor', {
      rutempresaproveedor: formatRut(rut).toLowerCase(),
    });
    return r.listaEmpresas?.[0] ?? null;
  }

  /** Full list of buying organizations (large and stable response: cache it for hours). */
  async listBuyers(): Promise<Company[]> {
    const r = await this.get<CompaniesResponse>('Empresas/BuscarComprador', {});
    return r.listaEmpresas ?? [];
  }

  // ─── Quota ───────────────────────────────────────────────────────

  quotaStatus(): QuotaStatus {
    this.resetQuotaOnNewDay();
    return {
      day: this.quota.day,
      used: this.quota.used,
      limit: this.dailyLimit,
      remaining: Math.max(0, this.dailyLimit - this.quota.used),
    };
  }

  /** Updates the local counter from the shared one (if there is a `quotaStore`) and returns the status. */
  async syncQuota(): Promise<QuotaStatus> {
    this.resetQuotaOnNewDay();
    if (this.quotaStore) {
      const day = this.quota.day;
      try {
        const used = await this.quotaStore.read(day);
        if (this.quota.day === day) this.quota.used = Math.max(this.quota.used, used);
      } catch {
        // with no store available the local counter is reported
      }
    }
    return this.quotaStatus();
  }

  /** Reserves one request from the daily quota; throws QuotaExceededError if none is left. */
  private async reserveQuota() {
    this.resetQuotaOnNewDay();
    if (this.quota.used >= this.dailyLimit) throw new QuotaExceededError(this.dailyLimit);
    if (this.quotaStore) {
      const day = this.quota.day;
      let total: number | undefined;
      try {
        total = await this.quotaStore.increment(day);
      } catch {
        // store down: keep going with the local counter so the service does not stop
      }
      if (total !== undefined) {
        // The local counter never goes back: if the store loses the key (eviction, restart),
        // what this instance already spent still counts.
        const used = Math.max(this.quota.day === day ? this.quota.used + 1 : 1, total);
        if (this.quota.day === day) this.quota.used = used;
        if (used > this.dailyLimit) throw new QuotaExceededError(this.dailyLimit);
        return;
      }
    }
    this.quota.used++;
  }

  // ─── HTTP core ───────────────────────────────────────────────────

  private listParams(f: ListFilters<string>): Record<string, string> {
    const p: Record<string, string> = {};
    if (f.date) p.fecha = formatMpDate(f.date);
    if (f.status) p.estado = f.status;
    if (f.buyerCode != null && f.buyerCode !== '') p.CodigoOrganismo = String(f.buyerCode);
    if (f.supplierCode != null && f.supplierCode !== '') p.CodigoProveedor = String(f.supplierCode);
    if ((p.CodigoOrganismo || p.CodigoProveedor) && !p.fecha) {
      // The API requires a date when filtering by buyer/supplier
      p.fecha = formatMpDate(todayInChile());
    }
    return p;
  }

  private resetQuotaOnNewDay() {
    const today = todayInChile();
    if (today !== this.quota.day) this.quota = { day: today, used: 0 };
  }

  /** Queues the request so there are never two in flight at the same time. */
  private get<T>(path: string, params: Record<string, string>): Promise<T> {
    // Queue cap: with a slow API each request can take minutes; without a cap the queue grows
    // without bound and keeps spending quota even after the users have left.
    if (this.pending >= this.maxQueue) {
      return Promise.reject(
        new ServiceUnavailableError('Too many requests to Mercado Público are waiting. Try again in a few seconds.'),
      );
    }
    this.pending++;
    const task = this.queue.then(() => this.runWithRetries<T>(path, params)).finally(() => this.pending--);
    // The queue keeps going even if this task fails
    this.queue = task.catch(() => undefined);
    return task;
  }

  /** An outage of the API itself (network, timeout, 5xx), not of the query: this is what counts for the circuit. */
  private static isOutage(e: unknown) {
    return e instanceof MercadoPublicoError && e.retryable && (e.status === undefined || e.status >= 500);
  }

  private circuitOpen() {
    return Date.now() < this.circuitOpenUntil;
  }

  private async runWithRetries<T>(path: string, params: Record<string, string>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      // Open circuit: the API keeps failing; it is not called (nor is quota spent) during the pause
      if (this.circuitOpen()) {
        throw new ServiceUnavailableError('Mercado Público is not responding. Try again in a few minutes.', lastError);
      }
      try {
        const r = await this.run<T>(path, params, attempt);
        this.consecutiveFailures = 0;
        this.consecutiveOpenings = 0;
        return r;
      } catch (e) {
        lastError = e;
        if (MercadoPublicoClient.isOutage(e) && ++this.consecutiveFailures >= this.circuitThreshold) {
          // Exponential pause with a cap: 30 s, 60 s, 120 s… up to circuitMaxPauseMs
          this.consecutiveOpenings++;
          const pause = Math.min(this.circuitPauseMs * 2 ** (this.consecutiveOpenings - 1), this.circuitMaxPauseMs);
          this.circuitOpenUntil = Date.now() + pause;
          // Half-open: after the pause ONE more outage is enough to reopen (a single probe request
          // per opening, not `threshold` requests). A success closes the circuit completely.
          this.consecutiveFailures = this.circuitThreshold - 1;
        }
        const retryable = e instanceof MercadoPublicoError && e.retryable;
        if (!retryable || attempt === this.retries) throw e;
        // exponential backoff with jitter: ~0.5s, 1s, 2s…
        await sleep(500 * 2 ** attempt + Math.random() * 250);
      }
    }
    throw lastError;
  }

  private async run<T>(path: string, params: Record<string, string>, attempt: number): Promise<T> {
    this.resetQuotaOnNewDay();
    if (this.quota.used >= this.dailyLimit) throw new QuotaExceededError(this.dailyLimit);

    const wait = this.lastRequest + this.minIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    await this.reserveQuota();

    const url = new URL(`${this.baseUrl}/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set('ticket', this.ticket);
    const logUrl = url.toString().replace(/([?&]ticket=)[^&]*/i, '$1***');

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    const t0 = Date.now();
    let ok = false;

    try {
      let res: Response;
      try {
        res = await this.fetchImpl(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
      } catch (e) {
        const aborted = (e as Error)?.name === 'AbortError';
        throw new MercadoPublicoError(
          aborted ? `Request timed out (${this.timeoutMs} ms)` : 'Could not connect to the Mercado Público API',
          { retryable: true, cause: e },
        );
      }

      const text = await res.text();
      let body: any;
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        throw new MercadoPublicoError(`Invalid response from the API (HTTP ${res.status})`, {
          status: res.status,
          retryable: res.status >= 500,
        });
      }

      // The API reports errors as { Codigo, Mensaje }, sometimes with HTTP 200 and others with 4xx/5xx
      if (body && typeof body === 'object' && 'Mensaje' in body && !('Listado' in body) && !('listaEmpresas' in body)) {
        const code = Number(body.Codigo) || undefined;
        // The API sometimes repeats the ticket in the message: it is hidden so it never reaches logs or whoever catches the error
        const message = String(body.Mensaje).replaceAll(this.ticket, '***');
        throw new MercadoPublicoError(message, {
          code,
          status: res.ok ? 502 : res.status,
          retryable: isTransientError(code, message) || res.status >= 500,
        });
      }

      if (!res.ok) {
        throw new MercadoPublicoError(`HTTP ${res.status} error from the Mercado Público API`, {
          status: res.status,
          retryable: res.status >= 500 || res.status === 429,
        });
      }

      ok = true;
      return body as T;
    } finally {
      clearTimeout(timer);
      this.lastRequest = Date.now();
      this.onRequest?.({ url: logUrl, ms: Date.now() - t0, ok, attempt });
    }
  }
}
