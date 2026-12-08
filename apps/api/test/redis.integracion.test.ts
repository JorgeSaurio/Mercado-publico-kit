import type { Options } from 'express-rate-limit';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { crearApp } from '../src/app.js';
import { CacheRedis } from '../src/cache.js';
import { crearFuenteMock } from '../src/mock.js';
import { StoreRedisResiliente } from '../src/rate-limit-store.js';
import { CircuitoRedis, almacenCuotaRedis, crearRedis } from '../src/redis.js';
import { ServicioMercadoPublico } from '../src/servicio.js';

// Se ejecuta solo con un Redis de pruebas: TEST_REDIS_URL=redis://localhost:6379/15
const URL_REDIS = process.env.TEST_REDIS_URL;

describe.skipIf(!URL_REDIS)('Redis (integración)', () => {
  const clientes: Redis[] = [];
  const nuevo = () => {
    const r = crearRedis(URL_REDIS!);
    clientes.push(r);
    return r;
  };
  const listo = async () => {
    const r = nuevo();
    await r.ping();
    return r;
  };
  const prefijo = `test:${process.pid}:`;

  beforeEach(async () => {
    const r = nuevo();
    await r.ping(); // espera la conexión: con Redis no listo, CacheRedis usa memoria a propósito
    await new CacheRedis(r, { prefijo }).limpiar();
  });

  afterAll(async () => {
    await Promise.allSettled(clientes.map((c) => c.quit()));
  });

  it('dos instancias comparten la caché', async () => {
    const a = new CacheRedis(await listo(), { prefijo });
    const b = new CacheRedis(await listo(), { prefijo });
    const cargar = vi.fn(async () => ({ hola: 'mundo' }));
    const r1 = await a.obtener('k', 60_000, cargar);
    const r2 = await b.obtener('k', 60_000, cargar);
    expect(r1.desdeCache).toBe(false);
    expect(r2).toMatchObject({ valor: { hola: 'mundo' }, desdeCache: true });
    expect(cargar).toHaveBeenCalledTimes(1);
    expect((await b.estadisticas()).aciertos).toBeGreaterThanOrEqual(1);
  });

  it('respeta el TTL', async () => {
    const c = new CacheRedis(await listo(), { prefijo });
    const cargar = vi.fn(async () => 1);
    await c.obtener('ttl', 50, cargar);
    await new Promise((r) => setTimeout(r, 120));
    await c.obtener('ttl', 50, cargar);
    expect(cargar).toHaveBeenCalledTimes(2);
  });

  it('deduplica entre instancias: solo una consulta la fuente', async () => {
    const instancias = await Promise.all(Array.from({ length: 4 }, async () => new CacheRedis(await listo(), { prefijo })));
    const cargar = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 150));
      return 'valor';
    });
    const rs = await Promise.all(instancias.flatMap((c) => [c.obtener('dup', 60_000, cargar), c.obtener('dup', 60_000, cargar)]));
    expect(cargar).toHaveBeenCalledTimes(1);
    expect(rs.every((r) => r.valor === 'valor')).toBe(true);
  });

  it('si la carga falla, libera el candado y la siguiente reintenta', async () => {
    const c = new CacheRedis(await listo(), { prefijo });
    await expect(c.obtener('err', 60_000, async () => Promise.reject(new Error('fuente caída')))).rejects.toThrow('fuente caída');
    await new Promise((r) => setTimeout(r, 20));
    expect((await c.obtener('err', 60_000, async () => 'ok')).valor).toBe('ok');
  });

  it('con Redis caído degrada a memoria sin colgarse', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const caido = crearRedis('redis://127.0.0.1:1');
    clientes.push(caido);
    const c = new CacheRedis(caido, { prefijo, log: () => undefined });
    const cargar = vi.fn(async () => 42);
    const t0 = Date.now();
    expect((await c.obtener('x', 60_000, cargar)).valor).toBe(42);
    expect((await c.obtener('x', 60_000, cargar)).desdeCache).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect((await c.estadisticas()).disponible).toBe(false);
    caido.disconnect();
    warn.mockRestore();
  });

  it('rate limit compartido entre instancias', async () => {
    const opciones = { windowMs: 60_000 } as Options;
    const a = new StoreRedisResiliente(new CircuitoRedis(await listo()), `${prefijo}rl:`);
    const b = new StoreRedisResiliente(new CircuitoRedis(await listo()), `${prefijo}rl:`);
    a.init(opciones);
    b.init(opciones);
    await a.increment('ip');
    await b.increment('ip');
    expect((await a.increment('ip')).totalHits).toBe(3);
    a.shutdown();
    b.shutdown();
  });

  it('con Redis caído la API arranca y los rate limits siguen activos (sin latencia extra)', async () => {
    const caido = crearRedis('redis://127.0.0.1:1');
    clientes.push(caido);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const circuito = new CircuitoRedis(caido);
    const app = crearApp({
      servicio: new ServicioMercadoPublico(crearFuenteMock(), { cache: new CacheRedis(caido, { circuito, log: () => undefined }) }),
      modoMock: true,
      tokenAdmin: 'z'.repeat(32),
      crearStoreRateLimit: (p) => new StoreRedisResiliente(circuito, `${prefijo}${p}:`),
    });
    const t0 = Date.now();
    const codigos: number[] = [];
    for (let i = 0; i < 12; i++) {
      codigos.push((await request(app).get('/api/v1/estado').set('Authorization', 'Bearer malo')).status);
    }
    expect(codigos.filter((c) => c === 429).length).toBe(2); // límite admin: 10 intentos fallidos
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect((await request(app).get('/api/v1/licitaciones?estado=activas')).status).toBe(200);
    caido.disconnect();
    warn.mockRestore();
  });

  it('con Redis colgado (conectado pero sin responder) solo la 1.ª petición espera el timeout', async () => {
    const colgado = await listo();
    // Cliente sin commandTimeout: su UNPAUSE puede esperar a que termine la pausa
    const admin = new Redis(URL_REDIS!);
    clientes.push(admin);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const circuito = new CircuitoRedis(colgado);
    const token = 'q'.repeat(32);
    const app = crearApp({
      servicio: new ServicioMercadoPublico(crearFuenteMock(), { cache: new CacheRedis(colgado, { circuito, prefijo, log: () => undefined }) }),
      modoMock: true,
      tokenAdmin: token,
      crearStoreRateLimit: (p) => new StoreRedisResiliente(circuito, `${prefijo}${p}:`),
    });
    const cuota = almacenCuotaRedis(circuito, prefijo + 'cuota:');
    // Redis deja de responder a todos los clientes, pero la conexión sigue en 'ready'
    await admin.call('CLIENT', 'PAUSE', '3000', 'ALL');
    try {
      expect(colgado.status).toBe('ready');
      const t1 = Date.now();
      await request(app).get('/api/v1/estado').set('Authorization', `Bearer ${token}`);
      expect(Date.now() - t1).toBeGreaterThan(1_500); // la primera paga el timeout y abre el circuito

      for (let i = 0; i < 3; i++) {
        const t = Date.now();
        const r = await request(app).get('/api/v1/estado').set('Authorization', `Bearer ${token}`);
        expect(r.status).toBe(200);
        expect(r.body.cache.disponible).toBe(false);
        expect(Date.now() - t).toBeLessThan(100);
      }
      const t = Date.now();
      await expect(cuota.incrementar('2026-12-08')).rejects.toThrow(/circuito/);
      expect(Date.now() - t).toBeLessThan(50);
    } finally {
      await admin.call('CLIENT', 'UNPAUSE');
      // no terminar hasta que Redis vuelva a responder: la pausa no debe afectar a otros tests
      await admin.ping();
      while ((await colgado.ping().catch(() => null)) !== 'PONG') await new Promise((r) => setTimeout(r, 100));
      warn.mockRestore();
    }
  }, 15_000);

  it('un error de respuesta de Redis no abre el circuito', async () => {
    const circuito = new CircuitoRedis(await listo());
    await expect(circuito.ejecutar((r) => r.call('COMANDO-INEXISTENTE'))).rejects.toThrow();
    expect(circuito.usable()).toBe(true);
  });

  it('cuenta la cuota diaria de forma atómica', async () => {
    const almacen = almacenCuotaRedis(new CircuitoRedis(await listo()), prefijo + 'cuota:');
    const totales = await Promise.all(Array.from({ length: 20 }, () => almacen.incrementar('2026-12-08')));
    expect(new Set(totales).size).toBe(20);
    expect(await almacen.leer('2026-12-08')).toBe(20);
    expect(await almacen.leer('2026-12-09')).toBe(0);
  });
});

