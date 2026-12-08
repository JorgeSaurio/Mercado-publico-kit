import compression from 'compression';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { rateLimit, type Options as RateLimitOptions, type Store } from 'express-rate-limit';
import helmet from 'helmet';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  MercadoPublicoError,
  PURCHASE_ORDER_STATUSES,
  QuotaExceededError,
  ServiceUnavailableError,
  TENDER_STATUSES,
  isValidRut,
  todayInChile,
} from '@mp/sdk';
import { AgentsError, type TenderAnalyzer } from './agents.js';
import { openapi } from './openapi.js';
import { MercadoPublicoService, isValidDate } from './service.js';

export interface AppOptions {
  service: MercadoPublicoService;
  corsOrigins?: string[];
  rateLimitPerMinute?: number;
  /** Queries NOT served from cache allowed per IP and hour (protects the ticket's daily quota). */
  newQueriesPerHour?: number;
  /** Queries NOT served from cache allowed per hour across ALL clients. */
  newQueriesGlobalPerHour?: number;
  webDist?: string;
  trustProxy?: string;
  mockMode?: boolean;
  /** Token to see the /status detail (exact quota and cache). Without it only the percentage is published. */
  adminToken?: string;
  /**
   * Creates the store for each rate limit (e.g. Redis) so the limits are shared across
   * instances. Without it, each process counts in memory. `prefix` tells the limiters apart.
   */
  createRateLimitStore?: (prefix: string) => Store;
  /** AI analysis (agents service). Without it, the /tenders/:code/analysis route answers 404. */
  analyzer?: TenderAnalyzer;
  /** New analyses (that call the model) per IP and hour. */
  analysisPerHour?: number;
  /** New analyses per hour across all clients: bounds spending on the model API. */
  analysisGlobalPerHour?: number;
  /** New analyses per day across all clients: daily spending cap. */
  analysisGlobalPerDay?: number;
}

/** Start of the data available in the Mercado Público API. */
const MIN_DATE = '2007-01-01';

// ─── Validation schemas ───────────────────────────────────────────

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the YYYY-MM-DD format')
  .refine(isValidDate, 'Nonexistent date')
  // There is no data before that in the API: querying would spend quota on a guaranteed empty list
  .refine((f) => f >= MIN_DATE, `The date cannot be earlier than ${MIN_DATE}`)
  .refine((f) => f <= todayInChile(), 'The date cannot be in the future')
  .optional();
const numericCode = z.string().regex(/^\d{1,10}$/, 'Must be a numeric code').optional();
const pagination = {
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(200).default(25),
  q: z.string().trim().max(120).optional(),
};

const TendersQuery = z.object({
  date,
  status: z.enum(TENDER_STATUSES).optional(),
  buyer: numericCode,
  supplier: numericCode,
  sort: z.enum(['closing_asc', 'closing_desc', 'name']).optional(),
  ...pagination,
});

const PurchaseOrdersQuery = z.object({
  date,
  status: z.enum(PURCHASE_ORDER_STATUSES).optional(),
  buyer: numericCode,
  supplier: numericCode,
  sort: z.enum(['name']).optional(),
  ...pagination,
});

const BuyersQuery = z.object(pagination);

// Codes like '1509-5-L114', '2097-241-SE14', '1057480-12-LE25'
const CodeParam = z.string().regex(/^[A-Za-z0-9-]{3,40}$/, 'Invalid code format');
// RUT with or without dots and dash ('76.123.456-7', '761234567'). The format is checked BEFORE the check
// digit: cleanRut discards any odd character and would let '<script>76123456-7' through.
const RutParam = /^\d{1,2}\.?\d{3}\.?\d{3}-?[\dkK]$/;

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly details?: unknown) {
    super(message);
  }
}

const sha256 = (s: string) => createHash('sha256').update(s).digest();

/**
 * Compares the received Bearer with the token without leaking information through response time.
 * The hashes (always 32 bytes) are compared so the token length is not revealed either.
 */
function isAdmin(req: Request, token?: string): boolean {
  if (!token) return false;
  const m = /^Bearer ([!-~]{1,512})$/i.exec(req.get('authorization') ?? '');
  if (!m) return false;
  return timingSafeEqual(sha256(m[1]!), sha256(token));
}

function parse<S extends z.ZodTypeAny>(schema: S, data: unknown): z.output<S> {
  const r = schema.safeParse(data);
  if (!r.success) {
    throw new HttpError(400, 'Invalid parameters', r.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
  }
  return r.data;
}

/** HTTP cache headers so the browser/CDN also help save quota. */
function httpCache(res: Response, seconds: number, fromCache: boolean, updatedAt: Date | string) {
  res.set('Cache-Control', `public, max-age=${seconds}, stale-while-revalidate=${seconds * 2}`);
  res.set('X-Cache', fromCache ? 'HIT' : 'MISS');
  res.set('X-Data-Updated', new Date(updatedAt).toISOString());
}

export function createApp(o: AppOptions) {
  const { service } = o;
  const app = express();

  /** Rate limit with a shared store if there is one (the store makes sure it never stays open if Redis fails). */
  const limiter = (prefix: string, options: Partial<RateLimitOptions>) =>
    rateLimit({
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      // IPv6: a client controls at least a /64 (usually a /56); the whole subnet is limited
      // (express-rate-limit rejects it together with a custom keyGenerator)
      ...(options.keyGenerator ? {} : { ipv6Subnet: 56 }),
      ...(o.createRateLimitStore ? { store: o.createRateLimitStore(prefix) } : {}),
      ...options,
    });

  if (o.trustProxy) app.set('trust proxy', /^\d+$/.test(o.trustProxy) ? Number(o.trustProxy) : o.trustProxy);
  app.disable('x-powered-by');
  app.use(
    helmet({
      // Strict CSP for the frontend served from this same backend (mitigates XSS and script injection)
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          // No 'unsafe-inline': React applies style={...} through the CSSOM, which CSP does not block
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          fontSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          frameAncestors: ["'none'"],
          formAction: ["'self'"],
        },
      },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
  // The app uses no camera, microphone, geolocation or payments: blocked in case code is injected
  app.use((_req, res, next) => {
    res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
    next();
  });
  app.use(compression());

  const api = express.Router();
  // Read-only API: any other method is rejected before reaching the routes
  api.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    res.set('Allow', 'GET, HEAD, OPTIONS');
    next(new HttpError(405, 'Method not allowed'));
  });
  api.use(
    cors({
      // Strict allowlist: without configured origins, CORS is enabled for nobody.
      // Requests without Origin (same origin, curl) need no CORS headers.
      origin: (origin, cb) => cb(null, !!origin && (o.corsOrigins ?? []).some((p) => p === origin || p === '*')),
      methods: ['GET'],
      exposedHeaders: ['X-Cache', 'X-Data-Updated'],
    }),
  );
  api.use(
    limiter('general', {
      windowMs: 60_000,
      limit: o.rateLimitPerMinute ?? 120,
      message: { error: 'Too many requests. Wait a moment and try again.' },
    }),
  );

  /**
   * COST limit: only responses not served from cache count (those that spend ticket quota).
   * Keeps a client from exhausting the 10,000 daily requests by varying date/buyer/code.
   */
  // "successful" = cost no quota: cache hit, rejected by validation, or rejected by the client
  // without calling the API (open circuit, full queue, quota exhausted → res.locals.noCost)
  const costNoQuota = (_req: Request, res: Response) =>
    res.getHeader('X-Cache') === 'HIT' || res.statusCode === 400 || res.locals.noCost === true;
  const costLimit = limiter('cost', {
    windowMs: 60 * 60_000,
    limit: o.newQueriesPerHour ?? 150,
    skipSuccessfulRequests: true,
    requestWasSuccessful: costNoQuota,
    message: { error: 'You have made too many new queries in the last hour. Try again later.' },
  });

  /**
   * GLOBAL budget of new queries per hour across all clients: even if someone spreads the load
   * over many IPs (botnet, several IPv6 /56), they cannot exhaust the day's quota in one hour.
   * No RateLimit headers: how much the service has left is not published.
   */
  const globalCostLimit = limiter('cost-global', {
    windowMs: 60 * 60_000,
    limit: o.newQueriesGlobalPerHour ?? 1_425,
    keyGenerator: () => 'global',
    standardHeaders: false,
    skipSuccessfulRequests: true,
    requestWasSuccessful: costNoQuota,
    message: { error: "The service reached this hour's limit of new queries. Try again later." },
  });

  /**
   * AI analysis limits: each new analysis costs money on the model API. Only requests that actually
   * called it count (res.locals.calledModel); a cached analysis is free.
   */
  const didNotCallModel = (_req: Request, res: Response) => res.locals.calledModel !== true;
  const analysisOptions: Partial<RateLimitOptions> = {
    skipSuccessfulRequests: true,
    requestWasSuccessful: didNotCallModel,
    // Rejected before querying Mercado Público: does not count against the quota cost limits
    handler: (_req, res, _next, options) => {
      res.locals.noCost = true;
      res.status(options.statusCode).json(options.message);
    },
  };
  const analysisLimit = limiter('analysis', {
    ...analysisOptions,
    windowMs: 60 * 60_000,
    limit: o.analysisPerHour ?? 10,
    message: { error: 'You have requested too many new analyses in the last hour. Try again later.' },
  });
  const globalAnalysisLimit = limiter('analysis-global', {
    ...analysisOptions,
    windowMs: 60 * 60_000,
    limit: o.analysisGlobalPerHour ?? 100,
    keyGenerator: () => 'global',
    standardHeaders: false,
    message: { error: "The service reached this hour's analysis limit. Try again later." },
  });
  // Daily spending cap: the hourly one alone is not enough (24 × the hourly limit)
  const dailyAnalysisLimit = limiter('analysis-day', {
    ...analysisOptions,
    windowMs: 24 * 60 * 60_000,
    limit: o.analysisGlobalPerDay ?? 300,
    keyGenerator: () => 'global',
    standardHeaders: false,
    message: { error: "The service reached today's analysis limit. Try again tomorrow." },
  });

  // ─── Routes ──────────────────────────────────────────────────────

  api.get('/health', (_req, res) => {
    res.json({ ok: true, mode: o.mockMode ? 'mock' : 'real', today: todayInChile(), analysis: !!o.analyzer });
  });

  // Failed admin token attempts per IP: slows brute force on ADMIN_TOKEN
  const adminLimit = limiter('admin', {
    windowMs: 15 * 60_000,
    limit: 10,
    skipSuccessfulRequests: true,
    // Counts only if Authorization was sent and turned out invalid
    requestWasSuccessful: (req) => !req.get('authorization') || isAdmin(req, o.adminToken),
    message: { error: 'Too many authentication attempts. Try again later.' },
  });

  api.get('/status', adminLimit, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const mode = o.mockMode ? 'mock' : 'real';
    const status = await service.status();
    if (isAdmin(req, o.adminToken)) {
      res.json({ mode, ...status });
      return;
    }
    // Public: only the usage level. Exact figures and the cache help plan quota abuse.
    const { used, limit } = status.quota;
    res.json({ mode, quota: { percent: Math.min(100, Math.round((used / limit) * 100)) } });
  });

  api.use(['/tenders', '/purchase-orders', '/suppliers'], costLimit, globalCostLimit);

  api.get('/tenders', async (req, res) => {
    const q = parse(TendersQuery, req.query);
    const r = await service.searchTenders(q);
    httpCache(res, 120, r.meta.fromCache, r.meta.updatedAt);
    res.json(r);
  });

  api.get('/tenders/:code', async (req, res) => {
    const code = parse(CodeParam, req.params.code);
    const { value, fromCache, updatedAt } = await service.tender(code);
    // Before the 404: a 404 served from cache must not count as a new query (costLimit)
    httpCache(res, value ? 300 : 60, fromCache, updatedAt); // 404: short cache (it may be published later)
    if (!value) throw new HttpError(404, `Tender ${code} not found`);
    res.json(value);
  });

  api.get('/tenders/:code/analysis', analysisLimit, globalAnalysisLimit, dailyAnalysisLimit, async (req, res) => {
    if (!o.analyzer) throw new HttpError(404, 'AI analysis is not enabled on this server');
    const code = parse(CodeParam, req.params.code);
    const tender = await service.tender(code);
    // X-Cache reflects the Mercado Público query (it is what costLimit measures)
    res.set('X-Cache', tender.fromCache ? 'HIT' : 'MISS');
    if (!tender.value) throw new HttpError(404, `Tender ${code} not found`);
    const r = await o.analyzer.analyze(tender.value, () => {
      res.locals.calledModel = true;
    });
    // Private: the analysis does not vary per user, but intermediate CDNs should not store it
    res.set('Cache-Control', 'private, max-age=3600');
    res.set('X-Analysis-Cache', r.fromCache ? 'HIT' : 'MISS');
    res.json({ ...r.value, fromCache: r.fromCache });
  });

  api.get('/purchase-orders', async (req, res) => {
    const q = parse(PurchaseOrdersQuery, req.query);
    const r = await service.searchPurchaseOrders(q);
    httpCache(res, 120, r.meta.fromCache, r.meta.updatedAt);
    res.json(r);
  });

  api.get('/purchase-orders/:code', async (req, res) => {
    const code = parse(CodeParam, req.params.code);
    const { value, fromCache, updatedAt } = await service.purchaseOrder(code);
    // Before the 404: a 404 served from cache must not count as a new query (costLimit)
    httpCache(res, value ? 300 : 60, fromCache, updatedAt); // 404: short cache (it may be published later)
    if (!value) throw new HttpError(404, `Purchase order ${code} not found`);
    res.json(value);
  });

  api.get('/suppliers/:rut', async (req, res) => {
    const rut = String(req.params.rut);
    if (!RutParam.test(rut) || !isValidRut(rut)) throw new HttpError(400, 'Invalid RUT. Check the check digit.');
    const { value, fromCache, updatedAt } = await service.supplier(rut);
    // Before the 404: a 404 served from cache must not count as a new query (costLimit)
    httpCache(res, value ? 3600 : 60, fromCache, updatedAt); // 404: short cache (it may be published later)
    if (!value) throw new HttpError(404, 'The RUT is not registered as a supplier in Mercado Público');
    res.json(value);
  });

  api.get('/buyers', async (req, res) => {
    const q = parse(BuyersQuery, req.query);
    const r = await service.buyers(q.q, q.page, q.perPage);
    httpCache(res, 3600, r.meta.fromCache, r.meta.updatedAt);
    res.json(r);
  });

  api.get('/openapi.json', (_req, res) => {
    res.json(openapi);
  });

  api.use((_req, _res, next) => next(new HttpError(404, 'Route not found')));

  app.use('/api/v1', api);

  // Serve the compiled frontend from the same backend (optional, for single-service deployments)
  if (o.webDist && existsSync(o.webDist)) {
    const dist = path.resolve(o.webDist);
    app.use(express.static(dist, { index: false, maxAge: '1h' }));
    app.get(/^(?!\/api\/).*/, (_req, res) => {
      res.set('Cache-Control', 'no-cache');
      res.sendFile(path.join(dist, 'index.html'));
    });
  }

  // ─── Error handling ──────────────────────────────────────────────

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, details: err.details });
      return;
    }
    if (err instanceof AgentsError) {
      if (err.retryAfterSec) res.set('Retry-After', String(err.retryAfterSec));
      res.status(err.status).json({ error: err.message });
      return;
    }
    if (err instanceof QuotaExceededError) {
      res.locals.noCost = true; // rejected before calling the API
      res.status(429).json({ error: 'The daily quota of Mercado Público queries is exhausted. Come back tomorrow.' });
      return;
    }
    if (err instanceof ServiceUnavailableError) {
      // Open circuit or full queue: the API was not called, so it does not count against the cost limits.
      // If it counted, with Mercado Público down normal traffic would exhaust the global budget.
      res.locals.noCost = true;
      res.set('Retry-After', '30');
      res.status(503).json({ error: err.message });
      return;
    }
    if (err instanceof MercadoPublicoError) {
      // The official API's raw text is not forwarded: it may reveal the ticket status or internal data.
      console.error(`[MP] error status=${err.status ?? '-'} code=${err.code ?? '-'}: ${err.message}`);
      const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 502;
      res.status(status).json({
        error: status === 502 ? 'Mercado Público did not respond correctly. Try again in a few minutes.' : 'The query could not be processed.',
      });
      return;
    }
    // 4xx errors from Express/body-parser (e.g. a badly encoded URL '%E0%A4%A'): not server failures
    const st = (err as { status?: unknown; statusCode?: unknown })?.status ?? (err as { statusCode?: unknown })?.statusCode;
    if (typeof st === 'number' && st >= 400 && st < 500) {
      res.status(st).json({ error: 'Invalid request' });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
