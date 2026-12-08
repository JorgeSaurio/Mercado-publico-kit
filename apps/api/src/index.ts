import { MercadoPublicoClient } from '@mp/sdk';
import { AnalizadorLicitaciones, ClienteAgentesHttp } from './agentes.js';
import { crearApp } from './app.js';
import { CacheMemoria, CacheRedis, type Cache } from './cache.js';
import { cargarConfig } from './config.js';
import { RepositorioPg, crearPool, migrar, type Repositorio } from './db.js';
import type { FuenteDatos } from './fuente.js';
import { crearFuenteMock } from './mock.js';
import { StoreRedisResiliente } from './rate-limit-store.js';
import { CircuitoRedis, almacenCuotaRedis, crearRedis } from './redis.js';
import { ServicioMercadoPublico } from './servicio.js';

const cfg = cargarConfig();

// ─── Redis (opcional): caché, rate limits y cuota compartidos ──────
const redis = cfg.REDIS_URL ? crearRedis(cfg.REDIS_URL) : undefined;
// Un solo breaker: si Redis se cuelga, caché, rate limits y cuota pasan juntos a memoria
const circuito = redis ? new CircuitoRedis(redis) : undefined;
const cache: Cache = redis
  ? new CacheRedis(redis, { circuito, respaldo: new CacheMemoria(200, Math.min(cfg.CACHE_MEMORIA_MAX_CHARS, 5_000_000)) })
  : new CacheMemoria(500, cfg.CACHE_MEMORIA_MAX_CHARS);

// ─── Postgres (opcional): histórico ────────────────────────────────
let repo: Repositorio | undefined;
if (cfg.DATABASE_URL) {
  const pool = crearPool(cfg.DATABASE_URL);
  // Sin migraciones aplicadas no se arranca: escribir sobre un esquema desconocido corrompería datos
  await migrar(pool);
  const r = new RepositorioPg(pool);
  repo = r;
  // Retención: al arrancar y una vez al día (varias instancias pueden hacerlo a la vez sin problema)
  const purgar = () =>
    r
      .purgarAntiguos(cfg.HISTORICO_RETENCION_DIAS)
      .then((n) => n && console.log(`[db] retención: ${n} registros de más de ${cfg.HISTORICO_RETENCION_DIAS} días eliminados`))
      .catch((e) => console.error(`[db] retención falló: ${(e as Error).message}`));
  void purgar();
  setInterval(purgar, 24 * 60 * 60_000).unref();
}

const fuente: FuenteDatos = cfg.MP_MOCK
  ? crearFuenteMock()
  : new MercadoPublicoClient({
      ticket: cfg.MP_TICKET,
      intervaloMinimoMs: cfg.MP_MIN_INTERVAL_MS,
      limiteDiario: cfg.MP_DAILY_LIMIT,
      almacenCuota: circuito ? almacenCuotaRedis(circuito) : undefined,
      // El RUT puede ser de una persona natural (dato personal, Ley 21.719): no se escribe en los logs
      onPeticion: ({ url, ms, ok, intento }) =>
        console.log(
          `[MP] ${ok ? 'OK ' : 'ERR'} ${ms}ms${intento ? ` (reintento ${intento})` : ''} ${url.replace(/(rutempresaproveedor=)[^&]+/i, '$1***')}`,
        ),
    });

const servicio = new ServicioMercadoPublico(fuente, { cache, repo });

// ─── Agentes (opcional): análisis con IA ───────────────────────────
// Caché propia con candado largo: un análisis tarda más que una consulta a Mercado Público, y sin
// candado dos instancias pagarían dos veces el mismo análisis.
const analizador =
  cfg.AGENTES_URL && cfg.AGENTES_TOKEN
    ? new AnalizadorLicitaciones(
        new ClienteAgentesHttp(cfg.AGENTES_URL, cfg.AGENTES_TOKEN),
        redis
          ? new CacheRedis(redis, {
              prefijo: 'mp:ana:',
              candadoMs: 240_000,
              esperaMaxMs: 210_000,
              circuito,
              respaldo: new CacheMemoria(200, 2_000_000),
            })
          : new CacheMemoria(500, 5_000_000),
      )
    : undefined;

const app = crearApp({
  servicio,
  corsOrigins: cfg.CORS_ORIGINS,
  rateLimitPorMinuto: cfg.CLIENT_RATE_LIMIT_PER_MIN,
  limiteConsultasNuevasPorHora: cfg.CLIENT_MISS_LIMIT_PER_HOUR,
  limiteConsultasNuevasGlobalPorHora: cfg.CLIENT_MISS_GLOBAL_PER_HOUR ?? Math.max(1, Math.round(cfg.MP_DAILY_LIMIT * 0.15)),
  webDist: cfg.WEB_DIST,
  trustProxy: cfg.TRUST_PROXY,
  modoMock: cfg.MP_MOCK,
  tokenAdmin: cfg.ADMIN_TOKEN,
  crearStoreRateLimit: circuito ? (prefijo) => new StoreRedisResiliente(circuito, `mp:rl:${prefijo}:`) : undefined,
  analizador,
  limiteAnalisisPorHora: cfg.AGENTES_ANALISIS_POR_HORA,
  limiteAnalisisGlobalPorHora: cfg.AGENTES_ANALISIS_GLOBAL_POR_HORA,
  limiteAnalisisGlobalPorDia: cfg.AGENTES_ANALISIS_GLOBAL_POR_DIA,
});

const server = app.listen(cfg.PORT, () => {
  console.log(
    `API Mercado Público escuchando en http://localhost:${cfg.PORT}/api/v1  (modo ${cfg.MP_MOCK ? 'MOCK' : 'REAL'}, ` +
      `caché ${redis ? 'Redis' : 'memoria'}, histórico ${repo ? 'Postgres' : 'desactivado'}, ` +
      `análisis IA ${analizador ? 'activado' : 'desactivado'})`,
  );
});

// Cortes de tiempo contra conexiones lentas (slowloris) que agotan sockets del servidor
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 100;

let cerrando = false;
for (const senal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(senal, () => {
    if (cerrando) return;
    cerrando = true;
    // Plazo máximo para no quedar colgado si algo no cierra
    setTimeout(() => process.exit(1), 10_000).unref();
    server.close(async () => {
      await servicio.esperarEscrituras();
      await Promise.allSettled([repo?.cerrar(), redis?.quit()]);
      process.exit(0);
    });
  });
}
