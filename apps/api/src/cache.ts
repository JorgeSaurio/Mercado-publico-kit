import type { Redis } from 'ioredis';
import { RedisCircuit, redisReady } from './redis.js';

export interface CacheResult<T> {
  value: T;
  fromCache: boolean;
  updatedAt: Date;
}

export interface CacheStats {
  type: 'memory' | 'redis';
  entries?: number;
  /** Memory only: approximate size in use (JSON characters). */
  size?: number;
  hits: number;
  misses: number;
  hitRate: number;
  /** Redis only: whether the last operation against Redis worked. */
  available?: boolean;
}

/** Cache with TTL and load deduplication. Implementations: memory (one instance) or Redis (several). */
export interface Cache {
  get<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<CacheResult<T>>;
  clear(): Promise<void>;
  stats(): Promise<CacheStats>;
}

const rate = (hits: number, misses: number) => {
  const total = hits + misses;
  return total ? Math.round((hits / total) * 1000) / 10 : 0;
};

/**
 * In-memory cache with TTL, an entry cap (LRU) and deduplication of in-flight requests:
 * if 50 users ask for the same thing at once, only ONE call is made to Mercado Público.
 * Suitable for a single instance; with several, use RedisCache.
 */
export class MemoryCache implements Cache {
  private data = new Map<string, { value: unknown; expires: number; created: number; size: number }>();
  private inFlight = new Map<string, Promise<unknown>>();
  private hits = 0;
  private misses = 0;
  private totalSize = 0;

  /**
   * @param maxEntries entry cap
   * @param maxSize approximate size cap (JSON characters; on the heap it takes about 4-5 times
   *   more). Default 15 M ≈ 70 MB, comfortably under the 512 MB mem_limit.
   */
  constructor(
    private readonly maxEntries = 500,
    private readonly maxSize = 15_000_000,
  ) {}

  private remove(key: string) {
    const e = this.data.get(key);
    if (!e) return;
    this.totalSize -= e.size;
    this.data.delete(key);
  }

  async get<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<CacheResult<T>> {
    const e = this.data.get(key);
    if (e && e.expires > Date.now()) {
      this.hits++;
      // reorder so it works as an LRU
      this.data.delete(key);
      this.data.set(key, e);
      return { value: e.value as T, fromCache: true, updatedAt: new Date(e.created) };
    }

    const pending = this.inFlight.get(key) as Promise<T> | undefined;
    if (pending) {
      this.hits++;
      const value = await pending;
      return { value, fromCache: true, updatedAt: new Date() };
    }

    this.misses++;
    const p = load();
    this.inFlight.set(key, p);
    try {
      const value = await p;
      const now = Date.now();
      const size = JSON.stringify(value ?? null).length;
      this.remove(key);
      // A value that exceeds the cap on its own is not stored (it is still returned)
      if (size <= this.maxSize) {
        this.data.set(key, { value, expires: now + ttlMs, created: now, size });
        this.totalSize += size;
      }
      while (this.data.size > this.maxEntries || this.totalSize > this.maxSize) {
        const first = this.data.keys().next().value;
        if (first === undefined) break;
        this.remove(first);
      }
      return { value, fromCache: false, updatedAt: new Date(now) };
    } finally {
      this.inFlight.delete(key);
    }
  }

  async clear() {
    this.data.clear();
    this.totalSize = 0;
  }

  async stats(): Promise<CacheStats> {
    return {
      type: 'memory',
      entries: this.data.size,
      size: this.totalSize,
      hits: this.hits,
      misses: this.misses,
      hitRate: rate(this.hits, this.misses),
    };
  }
}

export interface RedisCacheOptions {
  /** Prefix for every key (lets environments share one Redis). */
  prefix?: string;
  /** How long the load lock lasts (ms): must exceed the slowest query. */
  lockMs?: number;
  /** How long an instance waits for another to finish loading the same key before loading it itself. */
  maxWaitMs?: number;
  /** Fallback when Redis does not respond (default: an in-memory cache). */
  fallback?: Cache;
  log?: (message: string) => void;
  /** Breaker shared with rate limits and quota (default: its own, 15 s). */
  circuit?: RedisCircuit;
  /**
   * Time (ms) each instance keeps locally what it read from Redis. 0 = no L1.
   * Default 30 s: data may reach another instance up to 30 s later.
   */
  l1Ms?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Cache shared in Redis across several backend instances.
 *
 * - JSON values with native Redis expiry (PX).
 * - Local (same process) and distributed deduplication: a SET NX lock makes only one instance
 *   query Mercado Público; the others wait for the result (protects the quota).
 * - If Redis fails, it degrades to the in-memory fallback cache: the API keeps answering.
 */
export class RedisCache implements Cache {
  private readonly prefix: string;
  private readonly lockMs: number;
  private readonly maxWaitMs: number;
  private readonly fallback: Cache;
  private readonly log: (m: string) => void;
  private readonly circuit: RedisCircuit;
  private readonly l1Ms: number;
  private readonly l1: MemoryCache;
  private inFlight = new Map<string, Promise<CacheResult<unknown>>>();
  private available = true;

  constructor(private readonly redis: Redis, o: RedisCacheOptions = {}) {
    this.prefix = o.prefix ?? 'mp:cache:';
    this.lockMs = o.lockMs ?? 45_000;
    this.maxWaitMs = o.maxWaitMs ?? 35_000;
    // The fallback only covers Redis outages: smaller than a main in-memory cache
    this.fallback = o.fallback ?? new MemoryCache(200, 5_000_000);
    this.log = o.log ?? ((m) => console.warn(m));
    this.circuit = o.circuit ?? new RedisCircuit(redis);
    this.l1Ms = o.l1Ms ?? 30_000;
    this.l1 = new MemoryCache(200, 10_000_000);
  }

  private k(key: string) {
    return `${this.prefix}${key}`;
  }

  private failure(op: string, e: unknown) {
    if (this.available) this.log(`[cache] Redis unavailable (${op}): ${(e as Error)?.message ?? e}. Using memory.`);
    this.available = false;
    // Circuit breaker: if Redis is slow or hung, it is not asked again for a while
    this.circuit.open();
  }

  /** Redis connected and without recent failures. */
  private usable() {
    return this.circuit.usable();
  }

  private async read<T>(key: string): Promise<{ value: T; created: number } | null> {
    const raw = await this.redis.get(this.k(key));
    this.available = true;
    return raw ? (JSON.parse(raw) as { value: T; created: number }) : null;
  }

  private count(field: 'hits' | 'misses') {
    this.redis.hincrby(`${this.prefix}__stats`, field, 1).catch(() => undefined);
  }

  async get<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<CacheResult<T>> {
    // Without a ready connection or with recent failures, go straight to memory without waiting for timeouts
    if (!this.usable()) {
      if (!redisReady(this.redis)) this.failure('disconnected', new Error(this.redis.status));
      return this.fallback.get(key, ttlMs, load);
    }
    // A local L1 of a few seconds in front of Redis: avoids GET + JSON.parse of multi-MB lists on
    // every request and keeps the same value reference (lets computations on it be memoized).
    if (this.l1Ms > 0) {
      const r = await this.l1.get(key, Math.min(ttlMs, this.l1Ms), () => this.getShared(key, ttlMs, load));
      if (!r.fromCache) return r.value;
      this.count('hits');
      return { ...r.value, fromCache: true };
    }
    return this.getShared(key, ttlMs, load);
  }

  private async getShared<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<CacheResult<T>> {
    let stored: { value: T; created: number } | null;
    try {
      stored = await this.read<T>(key);
    } catch (e) {
      this.failure('get', e);
      return this.fallback.get(key, ttlMs, load);
    }
    if (stored) {
      this.count('hits');
      return { value: stored.value, fromCache: true, updatedAt: new Date(stored.created) };
    }

    const pending = this.inFlight.get(key) as Promise<CacheResult<T>> | undefined;
    if (pending) {
      const r = await pending;
      return { ...r, fromCache: true };
    }

    const p = this.loadWithLock(key, ttlMs, load);
    this.inFlight.set(key, p);
    try {
      return await p;
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async loadWithLock<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<CacheResult<T>> {
    const lock = this.k(`__lock:${key}`);
    const token = `${process.pid}:${Math.random().toString(36).slice(2)}`;
    const hit = (g: { value: T; created: number }): CacheResult<T> => {
      this.count('hits');
      return { value: g.value, fromCache: true, updatedAt: new Date(g.created) };
    };
    const deadline = Date.now() + this.maxWaitMs;
    let haveLock = false;

    // Loading only happens with the lock held. If the owner releases it (finished or failed), the
    // value is read again and SET NX is retried: two instances never load at the same time.
    // Loading without the lock happens only if Redis fails or the maximum wait expires.
    try {
      wait: for (;;) {
        haveLock = (await this.redis.set(lock, token, 'PX', this.lockMs, 'NX')) === 'OK';
        // Double check: another instance may have stored the value and released the lock between
        // our last read and the SET NX.
        const g = await this.read<T>(key);
        if (g) {
          if (haveLock) await this.release(lock, token);
          return hit(g);
        }
        if (haveLock) break;

        // Another instance is querying: wait for its result instead of spending quota
        let pause = 50;
        while (Date.now() < deadline) {
          await sleep(pause);
          pause = Math.min(pause * 2, 500);
          const g2 = await this.read<T>(key);
          if (g2) return hit(g2);
          if (!(await this.redis.exists(lock))) continue wait; // released: try to take it again
        }
        break; // wait expired
      }
    } catch (e) {
      this.failure('lock', e);
    }

    this.count('misses');
    try {
      const value = await load();
      const created = Date.now();
      try {
        await this.redis.set(this.k(key), JSON.stringify({ value, created }), 'PX', ttlMs);
      } catch (e) {
        this.failure('set', e);
      }
      return { value, fromCache: false, updatedAt: new Date(created) };
    } finally {
      if (haveLock) void this.release(lock, token);
    }
  }

  /** Releases the lock only if it is still ours. */
  private release(lock: string, token: string) {
    return this.redis
      .eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0", 1, lock, token)
      .catch(() => undefined);
  }

  async clear() {
    await this.fallback.clear();
    await this.l1.clear();
    let cursor = '0';
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', `${this.prefix}*`, 'COUNT', 500);
      if (keys.length) await this.redis.del(...keys);
      cursor = next;
    } while (cursor !== '0');
  }

  async stats(): Promise<CacheStats> {
    try {
      const s = await this.circuit.run((r) => r.hgetall(`${this.prefix}__stats`));
      const hits = Number(s.hits ?? 0);
      const misses = Number(s.misses ?? 0);
      this.available = true;
      return { type: 'redis', hits, misses, hitRate: rate(hits, misses), available: true };
    } catch {
      return { ...(await this.fallback.stats()), type: 'redis', available: false };
    }
  }
}
