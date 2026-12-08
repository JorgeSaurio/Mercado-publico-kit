import type { Options } from 'express-rate-limit';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { RedisCache } from '../src/cache.js';
import { createMockSource } from '../src/mock.js';
import { ResilientRedisStore } from '../src/rate-limit-store.js';
import { RedisCircuit, createRedis, redisQuotaStore } from '../src/redis.js';
import { MercadoPublicoService } from '../src/service.js';

// Runs only against a test Redis: TEST_REDIS_URL=redis://localhost:6379/15
const REDIS_URL = process.env.TEST_REDIS_URL;

describe.skipIf(!REDIS_URL)('Redis (integration)', () => {
  const clients: Redis[] = [];
  const fresh = () => {
    const r = createRedis(REDIS_URL!);
    clients.push(r);
    return r;
  };
  const ready = async () => {
    const r = fresh();
    await r.ping();
    return r;
  };
  const prefix = `test:${process.pid}:`;

  beforeEach(async () => {
    const r = fresh();
    await r.ping(); // waits for the connection: with Redis not ready, RedisCache uses memory on purpose
    await new RedisCache(r, { prefix }).clear();
  });

  afterAll(async () => {
    await Promise.allSettled(clients.map((c) => c.quit()));
  });

  it('two instances share the cache', async () => {
    const a = new RedisCache(await ready(), { prefix });
    const b = new RedisCache(await ready(), { prefix });
    const load = vi.fn(async () => ({ hello: 'world' }));
    const r1 = await a.get('k', 60_000, load);
    const r2 = await b.get('k', 60_000, load);
    expect(r1.fromCache).toBe(false);
    expect(r2).toMatchObject({ value: { hello: 'world' }, fromCache: true });
    expect(load).toHaveBeenCalledTimes(1);
    expect((await b.stats()).hits).toBeGreaterThanOrEqual(1);
  });

  it('honors the TTL', async () => {
    const c = new RedisCache(await ready(), { prefix });
    const load = vi.fn(async () => 1);
    await c.get('ttl', 50, load);
    await new Promise((r) => setTimeout(r, 120));
    await c.get('ttl', 50, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('deduplicates across instances: only one queries the source', async () => {
    const instances = await Promise.all(Array.from({ length: 4 }, async () => new RedisCache(await ready(), { prefix })));
    const load = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 150));
      return 'value';
    });
    const rs = await Promise.all(instances.flatMap((c) => [c.get('dup', 60_000, load), c.get('dup', 60_000, load)]));
    expect(load).toHaveBeenCalledTimes(1);
    expect(rs.every((r) => r.value === 'value')).toBe(true);
  });

  it('if loading fails, it releases the lock and the next one retries', async () => {
    const c = new RedisCache(await ready(), { prefix });
    await expect(c.get('err', 60_000, async () => Promise.reject(new Error('source down')))).rejects.toThrow('source down');
    await new Promise((r) => setTimeout(r, 20));
    expect((await c.get('err', 60_000, async () => 'ok')).value).toBe('ok');
  });

  it('with Redis down it degrades to memory without hanging', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const down = createRedis('redis://127.0.0.1:1');
    clients.push(down);
    const c = new RedisCache(down, { prefix, log: () => undefined });
    const load = vi.fn(async () => 42);
    const t0 = Date.now();
    expect((await c.get('x', 60_000, load)).value).toBe(42);
    expect((await c.get('x', 60_000, load)).fromCache).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect((await c.stats()).available).toBe(false);
    down.disconnect();
    warn.mockRestore();
  });

  it('rate limit shared across instances', async () => {
    const options = { windowMs: 60_000 } as Options;
    const a = new ResilientRedisStore(new RedisCircuit(await ready()), `${prefix}rl:`);
    const b = new ResilientRedisStore(new RedisCircuit(await ready()), `${prefix}rl:`);
    a.init(options);
    b.init(options);
    await a.increment('ip');
    await b.increment('ip');
    expect((await a.increment('ip')).totalHits).toBe(3);
    a.shutdown();
    b.shutdown();
  });

  it('with Redis down the API starts and rate limits stay active (no extra latency)', async () => {
    const down = createRedis('redis://127.0.0.1:1');
    clients.push(down);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const circuit = new RedisCircuit(down);
    const app = createApp({
      service: new MercadoPublicoService(createMockSource(), { cache: new RedisCache(down, { circuit, log: () => undefined }) }),
      mockMode: true,
      adminToken: 'z'.repeat(32),
      createRateLimitStore: (p) => new ResilientRedisStore(circuit, `${prefix}${p}:`),
    });
    const t0 = Date.now();
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) {
      codes.push((await request(app).get('/api/v1/status').set('Authorization', 'Bearer bad')).status);
    }
    expect(codes.filter((c) => c === 429).length).toBe(2); // admin limit: 10 failed attempts
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect((await request(app).get('/api/v1/tenders?status=activas')).status).toBe(200);
    down.disconnect();
    warn.mockRestore();
  });

  it('with Redis hung (connected but not answering) only the first request waits for the timeout', async () => {
    const hung = await ready();
    // Client without commandTimeout: its UNPAUSE may wait until the pause ends
    const admin = new Redis(REDIS_URL!);
    clients.push(admin);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const circuit = new RedisCircuit(hung);
    const token = 'q'.repeat(32);
    const app = createApp({
      service: new MercadoPublicoService(createMockSource(), { cache: new RedisCache(hung, { circuit, prefix, log: () => undefined }) }),
      mockMode: true,
      adminToken: token,
      createRateLimitStore: (p) => new ResilientRedisStore(circuit, `${prefix}${p}:`),
    });
    const quota = redisQuotaStore(circuit, prefix + 'quota:');
    // Redis stops answering every client, but the connection stays 'ready'
    await admin.call('CLIENT', 'PAUSE', '3000', 'ALL');
    try {
      expect(hung.status).toBe('ready');
      const t1 = Date.now();
      await request(app).get('/api/v1/status').set('Authorization', `Bearer ${token}`);
      expect(Date.now() - t1).toBeGreaterThan(1_500); // the first one pays the timeout and opens the circuit

      for (let i = 0; i < 3; i++) {
        const t = Date.now();
        const r = await request(app).get('/api/v1/status').set('Authorization', `Bearer ${token}`);
        expect(r.status).toBe(200);
        expect(r.body.cache.available).toBe(false);
        expect(Date.now() - t).toBeLessThan(100);
      }
      const t = Date.now();
      await expect(quota.increment('2026-12-08')).rejects.toThrow(/circuit/);
      expect(Date.now() - t).toBeLessThan(50);
    } finally {
      await admin.call('CLIENT', 'UNPAUSE');
      // do not finish until Redis answers again: the pause must not affect other tests
      await admin.ping();
      while ((await hung.ping().catch(() => null)) !== 'PONG') await new Promise((r) => setTimeout(r, 100));
      warn.mockRestore();
    }
  }, 15_000);

  it('a Redis reply error does not open the circuit', async () => {
    const circuit = new RedisCircuit(await ready());
    await expect(circuit.run((r) => r.call('NONEXISTENT-COMMAND'))).rejects.toThrow();
    expect(circuit.usable()).toBe(true);
  });

  it('counts the daily quota atomically', async () => {
    const store = redisQuotaStore(new RedisCircuit(await ready()), prefix + 'quota:');
    const totals = await Promise.all(Array.from({ length: 20 }, () => store.increment('2026-12-08')));
    expect(new Set(totals).size).toBe(20);
    expect(await store.read('2026-12-08')).toBe(20);
    expect(await store.read('2026-12-09')).toBe(0);
  });
});
