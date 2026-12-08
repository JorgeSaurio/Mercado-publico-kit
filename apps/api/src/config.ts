import { z } from 'zod';

const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

const Schema = z.object({
  MP_TICKET: z.string().optional().default(''),
  MP_MOCK: bool,
  PORT: z.coerce.number().int().positive().default(3001),
  CORS_ORIGINS: z
    .string()
    // capacitor://localhost = iOS; https://localhost = Android with androidScheme 'https'
    .default('http://localhost:5173,capacitor://localhost,https://localhost')
    .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean)),
  MP_DAILY_LIMIT: z.coerce.number().int().positive().default(9500),
  MP_MIN_INTERVAL_MS: z.coerce.number().int().nonnegative().default(250),
  CLIENT_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(120),
  /** New (uncached) queries per IP and hour: keeps one client from exhausting the daily quota. */
  CLIENT_MISS_LIMIT_PER_HOUR: z.coerce.number().int().positive().default(150),
  /** New queries per hour across all clients. Default: 15 % of the daily limit. */
  CLIENT_MISS_GLOBAL_PER_HOUR: z.coerce.number().int().positive().optional(),
  /** Folder with the frontend build, to serve it from the same backend (optional). */
  WEB_DIST: z.string().optional(),
  /** Number of proxies, IP or subnet to trust. 'true' (trust everyone) lets clients spoof their IP. */
  TRUST_PROXY: z
    .string()
    .optional()
    .refine((v) => v === undefined || !/^(true|\*)$/i.test(v.trim()), {
      message: 'TRUST_PROXY=true allows spoofing X-Forwarded-For: use the number of proxies (e.g. 1) or their IP/subnet',
    }),
  NODE_ENV: z.string().optional(),
  /** Redis for cache, rate limits and quota shared across instances. Without it, everything lives in memory. */
  REDIS_URL: z
    .string()
    .regex(/^rediss?:\/\//, 'REDIS_URL must start with redis:// or rediss://')
    .optional()
    .or(z.literal('').transform(() => undefined)),
  /** In-memory cache cap (JSON characters; on the heap it takes ~4-5 times more). 15 M ≈ 70 MB. */
  CACHE_MEMORY_MAX_CHARS: z.coerce.number().int().min(100_000).default(15_000_000),
  /** Days each history record is kept since its last update (Chilean Law 21.719). */
  HISTORY_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(730),
  /** Postgres for the tender/purchase order history. Without it, no history is stored. */
  DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\//, 'DATABASE_URL must start with postgres:// or postgresql://')
    .optional()
    .or(z.literal('').transform(() => undefined)),
  /** Token (min. 24 characters) to see the /api/v1/status detail with Authorization: Bearer. */
  ADMIN_TOKEN: z.string().min(24, 'ADMIN_TOKEN must be at least 24 characters long').optional(),
  /** Agents service (apps/agents), e.g. http://agents:8000. Without it, AI analysis is disabled. */
  AGENTS_URL: z
    .string()
    .regex(/^https?:\/\//, 'AGENTS_URL must start with http:// or https://')
    .optional()
    .or(z.literal('').transform(() => undefined)),
  /** Secret shared with the agents service (min. 32 characters). */
  AGENTS_TOKEN: z.string().min(32, 'AGENTS_TOKEN must be at least 32 characters long').optional(),
  /** New analyses (that call the model) per IP and hour. */
  AGENTS_ANALYSIS_PER_HOUR: z.coerce.number().int().positive().default(10),
  /** New analyses per hour across all clients (bounds spending on the model API). */
  AGENTS_ANALYSIS_GLOBAL_PER_HOUR: z.coerce.number().int().positive().default(100),
  /** New analyses per day across all clients (daily spending cap). */
  AGENTS_ANALYSIS_GLOBAL_PER_DAY: z.coerce.number().int().positive().default(300),
});

export type Config = z.infer<typeof Schema>;

/** Variables renamed in v2. Ignoring them silently would fall back to defaults (longer retention, higher spending caps). */
const RENAMED: Record<string, string> = {
  CACHE_MEMORIA_MAX_CHARS: 'CACHE_MEMORY_MAX_CHARS',
  HISTORICO_RETENCION_DIAS: 'HISTORY_RETENTION_DAYS',
  AGENTES_URL: 'AGENTS_URL',
  AGENTES_TOKEN: 'AGENTS_TOKEN',
  AGENTES_ANALISIS_POR_HORA: 'AGENTS_ANALYSIS_PER_HOUR',
  AGENTES_ANALISIS_GLOBAL_POR_HORA: 'AGENTS_ANALYSIS_GLOBAL_PER_HOUR',
  AGENTES_ANALISIS_GLOBAL_POR_DIA: 'AGENTS_ANALYSIS_GLOBAL_PER_DAY',
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const old = Object.keys(env).filter((k) => k in RENAMED || /^(AGENTES_|HISTORICO_|CACHE_MEMORIA_)/.test(k));
  if (old.length) {
    const list = old.map((k) => (RENAMED[k] ? `${k} → ${RENAMED[k]}` : `${k} (see .env.example)`)).join(', ');
    throw new Error(`Environment variables renamed in v2, update your .env: ${list}`);
  }
  const cfg = Schema.parse(env);
  if (!cfg.MP_MOCK && !cfg.MP_TICKET) {
    throw new Error('Missing MP_TICKET. Copy .env.example to .env and add your ticket, or use MP_MOCK=true for sample data.');
  }
  if (cfg.AGENTS_URL && !cfg.AGENTS_TOKEN) {
    throw new Error('AGENTS_URL requires AGENTS_TOKEN (the same value the agents service uses).');
  }
  if (cfg.NODE_ENV === 'production' && cfg.CORS_ORIGINS.includes('*')) {
    throw new Error('CORS_ORIGINS="*" is not allowed in production: list the exact origins.');
  }
  return cfg;
}
