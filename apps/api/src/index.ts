import { MercadoPublicoClient } from '@mp/sdk';
import { HttpAgentsClient, TenderAnalyzer } from './agents.js';
import { createApp } from './app.js';
import { MemoryCache, RedisCache, type Cache } from './cache.js';
import { loadConfig } from './config.js';
import { PgRepository, createPool, migrate, type Repository } from './db.js';
import { createMockSource } from './mock.js';
import { ResilientRedisStore } from './rate-limit-store.js';
import { RedisCircuit, createRedis, redisQuotaStore } from './redis.js';
import { MercadoPublicoService } from './service.js';
import type { DataSource } from './source.js';

const cfg = loadConfig();

// ─── Redis (optional): shared cache, rate limits and quota ─────────
const redis = cfg.REDIS_URL ? createRedis(cfg.REDIS_URL) : undefined;
// A single breaker: if Redis hangs, cache, rate limits and quota move to memory together
const circuit = redis ? new RedisCircuit(redis) : undefined;
const cache: Cache = redis
  ? new RedisCache(redis, { circuit, fallback: new MemoryCache(200, Math.min(cfg.CACHE_MEMORY_MAX_CHARS, 5_000_000)) })
  : new MemoryCache(500, cfg.CACHE_MEMORY_MAX_CHARS);

// ─── Postgres (optional): history ──────────────────────────────────
let repo: Repository | undefined;
if (cfg.DATABASE_URL) {
  const pool = createPool(cfg.DATABASE_URL);
  // No startup without the migrations applied: writing to an unknown schema would corrupt data
  await migrate(pool);
  const r = new PgRepository(pool);
  repo = r;
  // Retention: at startup and once a day (several instances can do it at the same time safely)
  const purge = () =>
    r
      .purgeOld(cfg.HISTORY_RETENTION_DAYS)
      .then((n) => n && console.log(`[db] retention: deleted ${n} records older than ${cfg.HISTORY_RETENTION_DAYS} days`))
      .catch((e) => console.error(`[db] retention failed: ${(e as Error).message}`));
  void purge();
  setInterval(purge, 24 * 60 * 60_000).unref();
}

const source: DataSource = cfg.MP_MOCK
  ? createMockSource()
  : new MercadoPublicoClient({
      ticket: cfg.MP_TICKET,
      minIntervalMs: cfg.MP_MIN_INTERVAL_MS,
      dailyLimit: cfg.MP_DAILY_LIMIT,
      quotaStore: circuit ? redisQuotaStore(circuit) : undefined,
      // The RUT may belong to a natural person (personal data, Law 21.719): it is not written to the logs
      onRequest: ({ url, ms, ok, attempt }) =>
        console.log(
          `[MP] ${ok ? 'OK ' : 'ERR'} ${ms}ms${attempt ? ` (retry ${attempt})` : ''} ${url.replace(/(rutempresaproveedor=)[^&]+/i, '$1***')}`,
        ),
    });

const service = new MercadoPublicoService(source, { cache, repo });

// ─── Agents (optional): AI analysis ────────────────────────────────
// Its own cache with a long lock: an analysis takes longer than a Mercado Público query, and without
// the lock two instances would pay twice for the same analysis.
const analyzer =
  cfg.AGENTS_URL && cfg.AGENTS_TOKEN
    ? new TenderAnalyzer(
        new HttpAgentsClient(cfg.AGENTS_URL, cfg.AGENTS_TOKEN),
        redis
          ? new RedisCache(redis, {
              prefix: 'mp:analysis:',
              lockMs: 240_000,
              maxWaitMs: 210_000,
              circuit,
              fallback: new MemoryCache(200, 2_000_000),
            })
          : new MemoryCache(500, 5_000_000),
      )
    : undefined;

const app = createApp({
  service,
  corsOrigins: cfg.CORS_ORIGINS,
  rateLimitPerMinute: cfg.CLIENT_RATE_LIMIT_PER_MIN,
  newQueriesPerHour: cfg.CLIENT_MISS_LIMIT_PER_HOUR,
  newQueriesGlobalPerHour: cfg.CLIENT_MISS_GLOBAL_PER_HOUR ?? Math.max(1, Math.round(cfg.MP_DAILY_LIMIT * 0.15)),
  webDist: cfg.WEB_DIST,
  trustProxy: cfg.TRUST_PROXY,
  mockMode: cfg.MP_MOCK,
  adminToken: cfg.ADMIN_TOKEN,
  createRateLimitStore: circuit ? (prefix) => new ResilientRedisStore(circuit, `mp:rl:${prefix}:`) : undefined,
  analyzer,
  analysisPerHour: cfg.AGENTS_ANALYSIS_PER_HOUR,
  analysisGlobalPerHour: cfg.AGENTS_ANALYSIS_GLOBAL_PER_HOUR,
  analysisGlobalPerDay: cfg.AGENTS_ANALYSIS_GLOBAL_PER_DAY,
});

const server = app.listen(cfg.PORT, () => {
  console.log(
    `Mercado Público API listening on http://localhost:${cfg.PORT}/api/v1  (${cfg.MP_MOCK ? 'MOCK' : 'REAL'} mode, ` +
      `${redis ? 'Redis' : 'memory'} cache, history ${repo ? 'Postgres' : 'disabled'}, ` +
      `AI analysis ${analyzer ? 'enabled' : 'disabled'})`,
  );
});

// Timeouts against slow connections (slowloris) that exhaust server sockets
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 100;

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    // Hard deadline so it never hangs if something does not close
    setTimeout(() => process.exit(1), 10_000).unref();
    server.close(async () => {
      await service.waitForWrites();
      await Promise.allSettled([repo?.close(), redis?.quit()]);
      process.exit(0);
    });
  });
}
