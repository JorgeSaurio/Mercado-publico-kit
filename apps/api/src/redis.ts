import { Redis, ReplyError } from 'ioredis';
import type { QuotaStore } from '@mp/sdk';

/**
 * Redis client configured to fail fast: if Redis goes down, each command fails after one
 * connection retry or 2 s at most, and the API degrades to memory instead of hanging.
 * The offline queue is kept for commands sent while the initial connection opens.
 */
export function createRedis(url: string) {
  const redis = new Redis(url, {
    maxRetriesPerRequest: 1,
    commandTimeout: 2_000,
    connectTimeout: 5_000,
    // reconnect with backoff up to 5 s
    retryStrategy: (attempts) => Math.min(attempts * 200, 5_000),
    lazyConnect: false,
  });
  let warned = false;
  redis.on('error', (e) => {
    if (!warned) console.warn(`[redis] ${e.message}`);
    warned = true;
  });
  redis.on('ready', () => {
    if (warned) console.log('[redis] connection recovered');
    warned = false;
  });
  return redis;
}

/** true if the connection is ready; otherwise it is better to go straight to the in-memory fallback (without waiting for timeouts). */
export const redisReady = (redis: Redis) => redis.status === 'ready';

/**
 * Single circuit breaker for everything that uses Redis (cache, rate limits, quota).
 * If Redis is disconnected, or hung (connected but not answering: status stays 'ready'),
 * the first command that fails or times out opens the circuit and, for `pauseMs`, every user
 * goes straight to their in-memory fallback without waiting for the 2 s timeout.
 */
export class RedisCircuit {
  private openUntil = 0;

  constructor(
    readonly redis: Redis,
    private readonly pauseMs = 15_000,
  ) {}

  usable() {
    return redisReady(this.redis) && Date.now() >= this.openUntil;
  }

  open() {
    this.openUntil = Date.now() + this.pauseMs;
  }

  /**
   * Runs against Redis if the circuit is closed. If Redis does not respond (timeout, connection),
   * it opens the circuit; if Redis answered with an error (ReplyError: invalid command, wrong key
   * type…), Redis is healthy and the error is only re-thrown.
   */
  async run<T>(fn: (redis: Redis) => Promise<T>): Promise<T> {
    if (!this.usable()) throw new Error('Redis unavailable (circuit open)');
    try {
      return await fn(this.redis);
    } catch (e) {
      if (!(e instanceof ReplyError)) this.open();
      throw e;
    }
  }
}

/** Daily ticket quota counter shared between instances (expires after 48 h). */
export function redisQuotaStore(circuit: RedisCircuit, prefix = 'mp:quota:'): QuotaStore {
  return {
    increment: (day) =>
      circuit.run(async (redis) => {
        const key = `${prefix}${day}`;
        const r = await redis.multi().incr(key).expire(key, 172_800).exec();
        const [err, total] = r?.[0] ?? [new Error('Redis transaction aborted'), null];
        if (err) throw err;
        return Number(total);
      }),
    read: (day) => circuit.run(async (redis) => Number((await redis.get(`${prefix}${day}`)) ?? 0)),
  };
}
