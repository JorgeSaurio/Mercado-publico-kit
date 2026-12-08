import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { MercadoPublicoError, QuotaExceededError, ServiceUnavailableError, todayInChile } from '@mp/sdk';
import { createApp, type AppOptions } from '../src/app.js';
import { createMockSource } from '../src/mock.js';
import { MercadoPublicoService } from '../src/service.js';

function app(extra: Partial<AppOptions> = {}) {
  const source = createMockSource();
  return { source, app: createApp({ service: new MercadoPublicoService(source), mockMode: true, trustProxy: '1', ...extra }) };
}

describe('new query limit (#6)', () => {
  it('rotating IPv6 inside the same /56 does not evade the per-client limit', async () => {
    const { app: a } = app({ newQueriesPerHour: 2 });
    const codes: number[] = [];
    for (let i = 1; i <= 6; i++) {
      const r = await request(a).get(`/api/v1/tenders/9999-${i}-L126`).set('X-Forwarded-For', `2001:db8:1:${i}::${i}`);
      codes.push(r.status);
    }
    expect(codes).toEqual([404, 404, 429, 429, 429, 429]);
  });

  it('IPv6 from different networks are different clients', async () => {
    const { app: a } = app({ newQueriesPerHour: 1 });
    const r1 = await request(a).get('/api/v1/tenders/9999-1-L126').set('X-Forwarded-For', '2001:db8:1::1');
    const r2 = await request(a).get('/api/v1/tenders/9999-2-L126').set('X-Forwarded-For', '2001:db9:1::1');
    expect([r1.status, r2.status]).toEqual([404, 404]);
  });

  it('the global budget stops traffic even if the load comes from many IPs', async () => {
    const { app: a } = app({ newQueriesPerHour: 100, newQueriesGlobalPerHour: 3 });
    const codes: number[] = [];
    for (let i = 1; i <= 5; i++) {
      const r = await request(a).get(`/api/v1/tenders/9999-${i}-L126`).set('X-Forwarded-For', `198.51.100.${i}`);
      codes.push(r.status);
    }
    expect(codes).toEqual([404, 404, 404, 429, 429]);
  });

  it('the global budget does not publish its allowance in the headers', async () => {
    const { app: a } = app({ newQueriesPerHour: 7, newQueriesGlobalPerHour: 999 });
    const r = await request(a).get('/api/v1/tenders?status=activas');
    expect(r.headers['ratelimit'] ?? '').not.toContain('999');
  });
});

describe('no-cost errors do not consume budget (#23)', () => {
  it('open circuit / full queue / quota exhausted do not exhaust the cost limits', async () => {
    const { app: a, source } = app({ newQueriesPerHour: 2, newQueriesGlobalPerHour: 2 });
    const spy = vi.spyOn(source, 'getTender');
    spy.mockRejectedValue(new ServiceUnavailableError('Mercado Público is not responding.'));
    const codes: number[] = [];
    for (let i = 1; i <= 4; i++) codes.push((await request(a).get(`/api/v1/tenders/9999-${i}-L126`)).status);
    spy.mockRejectedValue(new QuotaExceededError(10));
    for (let i = 5; i <= 6; i++) codes.push((await request(a).get(`/api/v1/tenders/9999-${i}-L126`)).status);
    expect(codes).toEqual([503, 503, 503, 503, 429, 429]);

    // Mercado Público comes back: the budget is still intact (without the fix, this would already be 429)
    spy.mockRestore();
    const after = [
      (await request(a).get('/api/v1/tenders/9999-7-L126')).status,
      (await request(a).get('/api/v1/tenders/9999-8-L126')).status,
      (await request(a).get('/api/v1/tenders/9999-9-L126')).status,
    ];
    expect(after).toEqual([404, 404, 429]);
  });

  it('the no-cost 503 reports Retry-After and the SDK message', async () => {
    const { app: a, source } = app();
    vi.spyOn(source, 'getPurchaseOrder').mockRejectedValue(new ServiceUnavailableError('Too many requests are waiting.'));
    const r = await request(a).get('/api/v1/purchase-orders/1-1-SE26');
    expect(r.status).toBe(503);
    expect(r.headers['retry-after']).toBe('30');
    expect(r.body.error).toMatch(/waiting/);
  });

  it('a real Mercado Público failure (the API was called) still counts', async () => {
    const { app: a, source } = app({ newQueriesPerHour: 2 });
    vi.spyOn(source, 'getTender').mockRejectedValue(new MercadoPublicoError('internal error', { status: 500 }));
    const codes: number[] = [];
    for (let i = 1; i <= 3; i++) codes.push((await request(a).get(`/api/v1/tenders/9999-${i}-L126`)).status);
    expect(codes).toEqual([502, 502, 429]);
  });

  it('404s are cached briefly in browsers and CDNs', async () => {
    const { app: a } = app();
    const r = await request(a).get('/api/v1/tenders/9999-1-L126');
    expect(r.status).toBe(404);
    expect(r.headers['cache-control']).toContain('max-age=60,');
  });
});

describe('edge cases (#11)', () => {
  it('rejects dates before the start of the data without spending quota', async () => {
    const { app: a, source } = app();
    const spy = vi.spyOn(source, 'listTenders');
    expect((await request(a).get('/api/v1/tenders?date=1000-01-01')).status).toBe(400);
    expect((await request(a).get('/api/v1/purchase-orders?date=2006-12-31')).status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
    expect((await request(a).get('/api/v1/tenders?date=2007-01-01')).status).toBe(200);
  });

  it('a 404 served from cache does not count as a new query', async () => {
    const { app: a } = app({ newQueriesPerHour: 2 });
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await request(a).get('/api/v1/tenders/9999-1-L126')).status);
    expect(codes).toEqual([404, 404, 404, 404]);
  });

  it('no date and date=today share the same query', async () => {
    const { app: a, source } = app();
    const spy = vi.spyOn(source, 'listPurchaseOrders');
    await request(a).get('/api/v1/purchase-orders');
    const r = await request(a).get(`/api/v1/purchase-orders?date=${todayInChile()}`);
    expect(r.headers['x-cache']).toBe('HIT');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('search ignores repeated terms and those past the cap', async () => {
    const { app: a } = app();
    const many = Array.from({ length: 30 }, (_, i) => `t${i}`).join(' ');
    // the first 8 do not exist: no results, but it answers fast and without error
    const r = await request(a).get(`/api/v1/tenders?status=todos&q=${encodeURIComponent(many)}`);
    expect(r.status).toBe(200);
    expect(r.body.total).toBe(0);
    const r2 = await request(a).get('/api/v1/tenders?status=todos&q=medical%20medical%20supplies');
    expect(r2.body.total).toBeGreaterThan(0);
  });
});
