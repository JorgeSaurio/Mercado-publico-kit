import { MemoryStore, type ClientRateLimitInfo, type Options, type Store } from 'express-rate-limit';
import type { CircuitoRedis } from './redis.js';

// Ventana fija: el primer golpe crea la clave con su expiración; los siguientes solo incrementan.
const LUA_INCREMENTAR = `
local ttl = redis.call('PTTL', KEYS[1])
if ttl <= 0 then
  redis.call('SET', KEYS[1], 1, 'PX', ARGV[1])
  return {1, tonumber(ARGV[1])}
end
return {redis.call('INCR', KEYS[1]), ttl}`;

/**
 * Store de express-rate-limit sobre Redis que nunca deja los límites abiertos:
 * - Si Redis no está conectado, está colgado o falla, cuenta en memoria (límite por instancia, pero activo).
 * - Usa el circuit breaker compartido (CircuitoRedis): tras un fallo, ni este store ni la caché ni la
 *   cuota vuelven a esperar a Redis durante la pausa.
 * - No usa SCRIPT LOAD en el constructor: crearlo nunca falla aunque Redis no esté.
 */
export class StoreRedisResiliente implements Store {
  readonly localKeys = false;
  private windowMs = 60_000;
  private readonly memoria = new MemoryStore();

  constructor(
    private readonly circuito: CircuitoRedis,
    readonly prefix: string,
  ) {}

  init(opciones: Options) {
    this.windowMs = opciones.windowMs;
    this.memoria.init(opciones);
  }

  async increment(clave: string): Promise<ClientRateLimitInfo> {
    try {
      const [hits, ttl] = (await this.circuito.ejecutar((r) =>
        r.eval(LUA_INCREMENTAR, 1, this.prefix + clave, this.windowMs),
      )) as [number, number];
      return { totalHits: Number(hits), resetTime: new Date(Date.now() + Number(ttl)) };
    } catch {
      return this.memoria.increment(clave);
    }
  }

  async decrement(clave: string) {
    try {
      await this.circuito.ejecutar((r) => r.decr(this.prefix + clave));
    } catch {
      await this.memoria.decrement(clave);
    }
  }

  async resetKey(clave: string) {
    await this.memoria.resetKey(clave);
    await this.circuito.ejecutar((r) => r.del(this.prefix + clave)).catch(() => undefined);
  }

  shutdown() {
    this.memoria.shutdown();
  }
}
