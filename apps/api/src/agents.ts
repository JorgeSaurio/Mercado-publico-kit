/**
 * Client for the agents service (Python/FastAPI, apps/agents).
 *
 * The Python service has no access to the Mercado Público ticket or the database: this API sends
 * it only the public tender fields it needs (no contacts or personal data), caches the result and
 * enforces the usage limits. Which model provider the service uses (Anthropic, OpenAI, DeepSeek,
 * Kimi, Gemini, a self-hosted model…) is its own configuration: nothing here depends on it.
 */
import { createHash } from 'node:crypto';
import type { Tender } from '@mp/sdk';
import type { Cache, CacheResult } from './cache.js';

/** What the Python service expects (apps/agents/mp_agents/models.py: TenderInput). */
export interface TenderForAnalysis {
  code: string;
  name: string;
  description?: string;
  status?: string;
  type?: string;
  currency?: string;
  estimated_amount?: number;
  buyer?: string;
  unit?: string;
  region?: string;
  commune?: string;
  dates: Record<string, string>;
  contract_duration?: string;
  renewable?: boolean;
  subcontracting?: string;
  payment_type?: string;
  funding_source?: string;
  complaints?: number;
  items: {
    category?: string;
    product?: string;
    description?: string;
    quantity?: number;
    unit?: string;
  }[];
}

export interface AnalysisResult {
  analysis: Record<string, unknown>;
  provider: string;
  model: string;
  generated_at: string;
  usage: { input_tokens: number; output_tokens: number };
}

export interface AgentsClient {
  analyzeTender(data: TenderForAnalysis): Promise<AnalysisResult>;
  /** "provider/model" currently configured in the agents service, part of the cache key. */
  identity?(): Promise<string | undefined>;
}

/** Agents service error, already translated into what is returned to the client. */
export class AgentsError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterSec?: number,
  ) {
    super(message);
  }
}

// Same caps the Python service validates: trimming happens here so long tenders are not rejected.
// They also bound the cost of each analysis (input tokens).
const MAX_TEXT = 500;
const MAX_DESCRIPTION = 20_000;
const MAX_ITEM_DESCRIPTION = 500;
const MAX_ITEMS = 100;
/** Total budget of free-text characters (description + items). Items are trimmed first. */
const MAX_CHARS = 60_000;

/**
 * Personal data that often shows up in free text ("questions to name@municipio.cl, fono …").
 * Masked before sending it to a third party (Chilean Law 21.719): the analysis does not need it.
 * The data is in Spanish, so the keyword patterns below match Spanish words.
 */
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
// The dash is mandatory: without it, any 8-9 digit amount would look like a RUT
const RUT = /\b\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]\b/g;
// Only Chilean phone formats (not amounts): with country code (+56 9 1234 5678, 56-2-2345-6789),
// mobile without code (9 1234 5678) or with the area code in parentheses ((2) 2345 6789)
const PHONE = [
  /\+?\b56[\s.-]?\(?\d{1,2}\)?[\s.-]?\d{3,4}[\s.-]?\d{4}\b/g,
  // Mobile without code: with some separator (9 1234 5678), or unseparated only after fono/cel/tel…
  // (without that condition, an amount like 950000000 would look like a mobile number)
  /\b9(?:[\s.-]\d{4}[\s.-]?\d{4}|\d{4}[\s.-]\d{4})\b/g,
  /(?<=\b(?:fono|cel(?:ular)?|tel(?:[eé]fono)?|whatsapp|m[oó]vil)\D{0,10})9\d{8}\b/gi,
  /\(\d{1,2}\)[\s.-]?\d{3,4}[\s.-]?\d{4}\b/g,
];

export function maskPersonalData(s: string): string {
  let r = s.replace(EMAIL, '[email]').replace(RUT, '[rut]');
  for (const re of PHONE) r = r.replace(re, '[phone]');
  return r;
}

/** Trims by code points (does not split emojis: a lone surrogate breaks the JSON in UTF-8). */
const trim = (s: string | null | undefined, max: number): string | undefined => {
  const t = s ? maskPersonalData(s).trim() : '';
  if (!t) return undefined;
  const cps = Array.from(t);
  return cps.length > max ? `${cps.slice(0, max - 1).join('')}…` : t;
};
const length = (s?: string) => (s ? Array.from(s).length : 0);
const number = (n: number | null | undefined): number | undefined => (typeof n === 'number' && Number.isFinite(n) ? n : undefined);

/** Allowlist of public fields. No officials in charge, emails, phones or RUTs of people. */
export function tenderForAnalysis(t: Tender): TenderForAnalysis {
  const dates: Record<string, string> = {};
  for (const [k, v] of Object.entries(t.Fechas ?? {})) {
    const s = trim(typeof v === 'string' ? v : undefined, MAX_TEXT);
    if (s) dates[k.slice(0, 60)] = s;
  }
  const duration = [t.TiempoDuracionContrato, t.TipoDuracionContrato].map((s) => s?.trim()).filter(Boolean).join(' ');
  const description = trim(t.Descripcion, MAX_DESCRIPTION);

  // Items until the character budget left by the description runs out
  let available = MAX_CHARS - length(description);
  const items: TenderForAnalysis['items'] = [];
  for (const i of (t.Items?.Listado ?? []).slice(0, MAX_ITEMS)) {
    const item = {
      category: trim(i.Categoria, MAX_TEXT),
      product: trim(i.NombreProducto, MAX_TEXT),
      description: trim(i.Descripcion, MAX_ITEM_DESCRIPTION),
      quantity: number(i.Cantidad),
      unit: trim(i.UnidadMedida, MAX_TEXT),
    };
    const cost = length(item.category) + length(item.product) + length(item.description) + length(item.unit);
    if (cost > available) break;
    available -= cost;
    items.push(item);
  }

  return {
    code: t.CodigoExterno,
    name: trim(t.Nombre, MAX_TEXT) ?? t.CodigoExterno,
    description,
    status: trim(t.Estado, MAX_TEXT),
    type: trim(t.Tipo, MAX_TEXT),
    currency: trim(t.Moneda, MAX_TEXT),
    estimated_amount: number(t.MontoEstimado),
    buyer: trim(t.Comprador?.NombreOrganismo, MAX_TEXT),
    unit: trim(t.Comprador?.NombreUnidad, MAX_TEXT),
    region: trim(t.Comprador?.RegionUnidad, MAX_TEXT),
    commune: trim(t.Comprador?.ComunaUnidad, MAX_TEXT),
    dates,
    contract_duration: trim(duration, MAX_TEXT),
    renewable: t.EsRenovable === undefined || t.EsRenovable === null ? undefined : t.EsRenovable === 1,
    subcontracting: trim(t.SubContratacion, MAX_TEXT),
    payment_type: trim(t.TipoPago, MAX_TEXT),
    funding_source: trim(t.FuenteFinanciamiento, MAX_TEXT),
    complaints: number(t.CantidadReclamos),
    items,
  };
}

export class HttpAgentsClient implements AgentsClient {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly timeoutMs = 200_000,
  ) {}

  private known?: string;
  private checkedAt = 0;

  /**
   * Reads provider/model from GET /health, refreshed at most once a minute. If the service doesn't
   * answer, the last known value is kept so cached analyses are still served.
   */
  async identity(): Promise<string | undefined> {
    if (Date.now() - this.checkedAt < 60_000) return this.known;
    this.checkedAt = Date.now();
    try {
      const res = await fetch(new URL('/health', this.url), { signal: AbortSignal.timeout(3_000), redirect: 'error' });
      if (res.ok) {
        const h = (await res.json()) as { provider?: unknown; model?: unknown };
        if (typeof h.provider === 'string' && typeof h.model === 'string') this.known = `${h.provider}/${h.model}`;
      } else await res.body?.cancel();
    } catch {
      // keeps the last known identity
    }
    return this.known;
  }

  async analyzeTender(data: TenderForAnalysis): Promise<AnalysisResult> {
    let res: Response;
    try {
      res = await fetch(new URL('/v1/analysis/tender', this.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
        body: JSON.stringify({ tender: data }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (e) {
      const timeout = (e as Error).name === 'TimeoutError';
      console.error(`[agents] ${timeout ? 'timeout' : 'no connection'}: ${(e as Error).message}`);
      throw new AgentsError(timeout ? 504 : 503, 'The analysis service is unavailable. Try again later.', 30);
    }
    if (res.ok) return (await res.json()) as AnalysisResult;

    // The internal service's text is not forwarded: it is translated into our own messages
    await res.body?.cancel();
    console.error(`[agents] response ${res.status}`);
    if (res.status === 422) throw new AgentsError(422, 'This tender could not be analyzed.');
    if (res.status === 503) {
      const sec = Number(res.headers.get('retry-after'));
      // 503 covers busy, model limit and misconfigured key: generic message
      throw new AgentsError(503, 'Analysis is not available right now. Try again in a few minutes.', Number.isFinite(sec) && sec > 0 ? sec : 30);
    }
    if (res.status === 504) throw new AgentsError(504, 'The analysis took too long. Try again.');
    // 401 (misconfigured token), 5xx and others
    throw new AgentsError(502, 'The analysis service did not respond correctly.');
  }
}

/** Lasts longer than the detail: if the tender changes, the fingerprint changes and it is analyzed again. */
const ANALYSIS_TTL = 7 * 24 * 60 * 60_000;

export class TenderAnalyzer {
  constructor(
    private readonly client: AgentsClient,
    private readonly cache: Cache,
  ) {}

  /**
   * Analyzes the tender. `onModelCall` is invoked only when the model will really be called
   * (no cached analysis), so the usage limits count only those requests.
   */
  async analyze(t: Tender, onModelCall?: () => void): Promise<CacheResult<AnalysisResult>> {
    const data = tenderForAnalysis(t);
    // Provider and model are part of the fingerprint: switching them doesn't serve the previous one's analyses
    const identity = (await this.client.identity?.()) ?? 'unknown';
    const fingerprint = createHash('sha256').update(identity).update('\n').update(JSON.stringify(data)).digest('hex').slice(0, 16);
    return this.cache.get(`analysis:tender:${data.code}:${fingerprint}`, ANALYSIS_TTL, () => {
      onModelCall?.();
      return this.client.analyzeTender(data);
    });
  }
}
