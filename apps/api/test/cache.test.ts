import { describe, expect, it } from 'vitest';
import { CacheMemoria } from '../src/cache.js';

describe('CacheMemoria', () => {
  it('respeta el tope de tamaño expulsando lo más antiguo', async () => {
    const c = new CacheMemoria(500, 1_000);
    const grande = 'x'.repeat(400);
    await c.obtener('a', 60_000, async () => grande);
    await c.obtener('b', 60_000, async () => grande);
    await c.obtener('c', 60_000, async () => grande); // supera 1.000: sale 'a'
    const s = await c.estadisticas();
    expect(s.entradas).toBe(2);
    expect(s.tamano).toBeLessThanOrEqual(1_000);
    expect((await c.obtener('a', 60_000, async () => 'nuevo')).desdeCache).toBe(false);
  });

  it('no guarda un valor que por sí solo supera el tope, pero lo responde', async () => {
    const c = new CacheMemoria(500, 100);
    const r = await c.obtener('enorme', 60_000, async () => 'y'.repeat(500));
    expect(r.valor).toHaveLength(500);
    expect((await c.estadisticas()).entradas).toBe(0);
  });
});
