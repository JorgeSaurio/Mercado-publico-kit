import { describe, expect, it } from 'vitest';
import { MemoryCache } from '../src/cache.js';

describe('MemoryCache', () => {
  it('honors the size cap by evicting the oldest', async () => {
    const c = new MemoryCache(500, 1_000);
    const big = 'x'.repeat(400);
    await c.get('a', 60_000, async () => big);
    await c.get('b', 60_000, async () => big);
    await c.get('c', 60_000, async () => big); // exceeds 1,000: 'a' goes out
    const s = await c.stats();
    expect(s.entries).toBe(2);
    expect(s.size).toBeLessThanOrEqual(1_000);
    expect((await c.get('a', 60_000, async () => 'new')).fromCache).toBe(false);
  });

  it('does not store a value that exceeds the cap on its own, but returns it', async () => {
    const c = new MemoryCache(500, 100);
    const r = await c.get('huge', 60_000, async () => 'y'.repeat(500));
    expect(r.value).toHaveLength(500);
    expect((await c.stats()).entries).toBe(0);
  });
});
