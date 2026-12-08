import { MemoryStore, type ClientRateLimitInfo, type Options, type Store } from 'express-rate-limit';
import type { RedisCircuit } from './redis.js';

// Fixed window: the first hit creates the key with its expiry; the following ones only increment.
const LUA_INCREMENT = `
local ttl = redis.call('PTTL', KEYS[1])
if ttl <= 0 then
  redis.call('SET', KEYS[1], 1, 'PX', ARGV[1])
  return {1, tonumber(ARGV[1])}
end
return {redis.call('INCR', KEYS[1]), ttl}`;

/**
 * express-rate-limit store on Redis that never leaves the limits open:
 * - If Redis is not connected, is hung or fails, it counts in memory (per-instance limit, but active).
 * - Uses the shared circuit breaker (RedisCircuit): after a failure, neither this store nor the cache
 *   nor the quota wait for Redis again during the pause.
 * - Does not use SCRIPT LOAD in the constructor: creating it never fails even without Redis.
 */
export class ResilientRedisStore implements Store {
  readonly localKeys = false;
  private windowMs = 60_000;
  private readonly memory = new MemoryStore();

  constructor(
    private readonly circuit: RedisCircuit,
    readonly prefix: string,
  ) {}

  init(options: Options) {
    this.windowMs = options.windowMs;
    this.memory.init(options);
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    try {
      const [hits, ttl] = (await this.circuit.run((r) => r.eval(LUA_INCREMENT, 1, this.prefix + key, this.windowMs))) as [
        number,
        number,
      ];
      return { totalHits: Number(hits), resetTime: new Date(Date.now() + Number(ttl)) };
    } catch {
      return this.memory.increment(key);
    }
  }

  async decrement(key: string) {
    try {
      await this.circuit.run((r) => r.decr(this.prefix + key));
    } catch {
      await this.memory.decrement(key);
    }
  }

  async resetKey(key: string) {
    await this.memory.resetKey(key);
    await this.circuit.run((r) => r.del(this.prefix + key)).catch(() => undefined);
  }

  shutdown() {
    this.memory.shutdown();
  }
}
