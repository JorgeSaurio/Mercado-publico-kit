import { Redis, ReplyError } from 'ioredis';
import type { AlmacenCuota } from '@mp/sdk';

/**
 * Cliente Redis configurado para fallar rápido: si Redis cae, cada comando falla tras un
 * reintento de conexión o 2 s como máximo, y la API degrada a memoria en vez de quedarse colgada.
 * La cola offline se mantiene para los comandos enviados mientras la conexión inicial se abre.
 */
export function crearRedis(url: string) {
  const redis = new Redis(url, {
    maxRetriesPerRequest: 1,
    commandTimeout: 2_000,
    connectTimeout: 5_000,
    // reconexión con backoff hasta 5 s
    retryStrategy: (intentos) => Math.min(intentos * 200, 5_000),
    lazyConnect: false,
  });
  let avisado = false;
  redis.on('error', (e) => {
    if (!avisado) console.warn(`[redis] ${e.message}`);
    avisado = true;
  });
  redis.on('ready', () => {
    if (avisado) console.log('[redis] conexión recuperada');
    avisado = false;
  });
  return redis;
}

/** true si la conexión está lista; si no, conviene ir directo al respaldo en memoria (sin esperar timeouts). */
export const redisListo = (redis: Redis) => redis.status === 'ready';

/**
 * Circuit breaker único para todo lo que usa Redis (caché, rate limits, cuota).
 * Si Redis está desconectado, o colgado (conectado pero sin responder: status sigue en 'ready'),
 * el primer comando que falle o expire abre el circuito y, durante `pausaMs`, todos los usuarios
 * van directo a su respaldo en memoria sin esperar el timeout de 2 s.
 */
export class CircuitoRedis {
  private abiertoHasta = 0;

  constructor(
    readonly redis: Redis,
    private readonly pausaMs = 15_000,
  ) {}

  usable() {
    return redisListo(this.redis) && Date.now() >= this.abiertoHasta;
  }

  abrir() {
    this.abiertoHasta = Date.now() + this.pausaMs;
  }

  /**
   * Ejecuta contra Redis si el circuito está cerrado. Si Redis no responde (timeout, conexión),
   * abre el circuito; si Redis respondió con un error (ReplyError: comando inválido, tipo de
   * clave incorrecto…), Redis está sano y solo se relanza.
   */
  async ejecutar<T>(fn: (redis: Redis) => Promise<T>): Promise<T> {
    if (!this.usable()) throw new Error('Redis no disponible (circuito abierto)');
    try {
      return await fn(this.redis);
    } catch (e) {
      if (!(e instanceof ReplyError)) this.abrir();
      throw e;
    }
  }
}

/** Contador diario de cuota del ticket compartido entre instancias (expira a las 48 h). */
export function almacenCuotaRedis(circuito: CircuitoRedis, prefijo = 'mp:cuota:'): AlmacenCuota {
  return {
    incrementar: (dia) =>
      circuito.ejecutar(async (redis) => {
        const clave = `${prefijo}${dia}`;
        const r = await redis.multi().incr(clave).expire(clave, 172_800).exec();
        const [err, total] = r?.[0] ?? [new Error('Transacción Redis abortada'), null];
        if (err) throw err;
        return Number(total);
      }),
    leer: (dia) => circuito.ejecutar(async (redis) => Number((await redis.get(`${prefijo}${dia}`)) ?? 0)),
  };
}
