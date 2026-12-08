import { z } from 'zod';

const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

const Esquema = z.object({
  MP_TICKET: z.string().optional().default(''),
  MP_MOCK: bool,
  PORT: z.coerce.number().int().positive().default(3001),
  CORS_ORIGINS: z
    .string()
    // capacitor://localhost = iOS; https://localhost = Android con androidScheme 'https'
    .default('http://localhost:5173,capacitor://localhost,https://localhost')
    .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean)),
  MP_DAILY_LIMIT: z.coerce.number().int().positive().default(9500),
  MP_MIN_INTERVAL_MS: z.coerce.number().int().nonnegative().default(250),
  CLIENT_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(120),
  /** Consultas nuevas (no cacheadas) por IP y hora: evita que un cliente agote la cuota diaria. */
  CLIENT_MISS_LIMIT_PER_HOUR: z.coerce.number().int().positive().default(150),
  /** Consultas nuevas por hora sumando a todos los clientes. Por defecto, 15 % del límite diario. */
  CLIENT_MISS_GLOBAL_PER_HOUR: z.coerce.number().int().positive().optional(),
  /** Carpeta con el build del frontend para servirlo desde el mismo backend (opcional). */
  WEB_DIST: z.string().optional(),
  /** Número de proxies, IP o subred de confianza. 'true' (confiar en todos) permite falsificar la IP del cliente. */
  TRUST_PROXY: z
    .string()
    .optional()
    .refine((v) => v === undefined || !/^(true|\*)$/i.test(v.trim()), {
      message: 'TRUST_PROXY=true permite falsificar X-Forwarded-For: usa el número de proxies (p. ej. 1) o su IP/subred',
    }),
  NODE_ENV: z.string().optional(),
  /** Redis para caché, rate limits y cuota compartidos entre instancias. Sin él, todo vive en memoria. */
  REDIS_URL: z
    .string()
    .regex(/^rediss?:\/\//, 'REDIS_URL debe empezar con redis:// o rediss://')
    .optional()
    .or(z.literal('').transform(() => undefined)),
  /** Tope de la caché en memoria (caracteres de JSON; en heap ocupa ~4-5 veces más). 15 M ≈ 70 MB. */
  CACHE_MEMORIA_MAX_CHARS: z.coerce.number().int().min(100_000).default(15_000_000),
  /** Días que se conserva cada registro del histórico desde su última actualización (Ley 21.719). */
  HISTORICO_RETENCION_DIAS: z.coerce.number().int().min(1).max(3650).default(730),
  /** Postgres para el histórico de licitaciones/OC. Sin él, no se guarda histórico. */
  DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\//, 'DATABASE_URL debe empezar con postgres:// o postgresql://')
    .optional()
    .or(z.literal('').transform(() => undefined)),
  /** Token (mín. 24 caracteres) para ver el detalle de /api/v1/estado con Authorization: Bearer. */
  ADMIN_TOKEN: z.string().min(24, 'ADMIN_TOKEN debe tener al menos 24 caracteres').optional(),
  /** Servicio de agentes (apps/agents), p. ej. http://agentes:8000. Sin él, el análisis con IA queda desactivado. */
  AGENTES_URL: z
    .string()
    .regex(/^https?:\/\//, 'AGENTES_URL debe empezar con http:// o https://')
    .optional()
    .or(z.literal('').transform(() => undefined)),
  /** Secreto compartido con el servicio de agentes (mín. 32 caracteres). */
  AGENTES_TOKEN: z.string().min(32, 'AGENTES_TOKEN debe tener al menos 32 caracteres').optional(),
  /** Análisis nuevos (que llaman al modelo) por IP y hora. */
  AGENTES_ANALISIS_POR_HORA: z.coerce.number().int().positive().default(10),
  /** Análisis nuevos por hora sumando a todos los clientes (acota el gasto en la API del modelo). */
  AGENTES_ANALISIS_GLOBAL_POR_HORA: z.coerce.number().int().positive().default(100),
  /** Análisis nuevos por día sumando a todos los clientes (tope de gasto diario). */
  AGENTES_ANALISIS_GLOBAL_POR_DIA: z.coerce.number().int().positive().default(300),
});

export type Config = z.infer<typeof Esquema>;

export function cargarConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cfg = Esquema.parse(env);
  if (!cfg.MP_MOCK && !cfg.MP_TICKET) {
    throw new Error(
      'Falta MP_TICKET. Copia .env.example a .env y agrega tu ticket, o usa MP_MOCK=true para datos de ejemplo.',
    );
  }
  if (cfg.AGENTES_URL && !cfg.AGENTES_TOKEN) {
    throw new Error('AGENTES_URL requiere AGENTES_TOKEN (el mismo valor que usa el servicio de agentes).');
  }
  if (cfg.NODE_ENV === 'production' && cfg.CORS_ORIGINS.includes('*')) {
    throw new Error('CORS_ORIGINS="*" no está permitido en producción: indica los orígenes exactos.');
  }
  return cfg;
}
