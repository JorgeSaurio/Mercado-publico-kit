import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MercadoPublicoError } from '@mp/sdk';
import { createApp } from '../src/app.js';
import { createMockSource } from '../src/mock.js';
import { MercadoPublicoService } from '../src/service.js';
import type { DataSource } from '../src/source.js';

let source: DataSource;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  source = createMockSource();
  app = createApp({ service: new MercadoPublicoService(source), corsOrigins: ['http://localhost:5173'], mockMode: true });
});

describe('API', () => {
  it('answers the healthcheck', async () => {
    const r = await request(app).get('/api/v1/health');
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
  });

  it('lists active tenders paginated and with a status name', async () => {
    const r = await request(app).get('/api/v1/tenders?status=activas&perPage=10');
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(10);
    expect(r.body.total).toBeGreaterThan(10);
    expect(r.body.items.every((t: any) => t.statusName === 'Published')).toBe(true);
    // sorted by ascending closing date
    const closings = r.body.items.map((t: any) => t.FechaCierre);
    expect([...closings].sort()).toEqual(closings);
  });

  it('caches: the second query does not call the source again', async () => {
    const spy = vi.spyOn(source, 'activeTenders');
    await request(app).get('/api/v1/tenders?status=activas');
    const r2 = await request(app).get('/api/v1/tenders?status=activas&page=2');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(r2.headers['x-cache']).toBe('HIT');
  });

  it('deduplicates identical simultaneous requests', async () => {
    const spy = vi.spyOn(source, 'listPurchaseOrders');
    await Promise.all(Array.from({ length: 5 }, () => request(app).get('/api/v1/purchase-orders')));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('filters by text ignoring accents', async () => {
    const r = await request(app).get('/api/v1/tenders?status=todos&q=valparaiso%20supplies&perPage=200');
    expect(r.status).toBe(200);
    expect(r.body.total).toBeGreaterThan(0);
    expect(r.body.items.every((t: any) => t.Nombre.includes('Valparaíso') && t.Nombre.includes('supplies'))).toBe(true);
  });

  it('validates parameters', async () => {
    expect((await request(app).get('/api/v1/tenders?status=madeup')).status).toBe(400);
    expect((await request(app).get('/api/v1/tenders?date=2024-13-01')).status).toBe(400);
    expect((await request(app).get('/api/v1/tenders?date=2999-01-01')).status).toBe(400);
    expect((await request(app).get('/api/v1/purchase-orders?perPage=1000')).status).toBe(400);
  });

  it('returns the detail of a tender and 404 if it does not exist', async () => {
    const list = await request(app).get('/api/v1/tenders?status=todos&perPage=1');
    const code = list.body.items[0].CodigoExterno;
    const det = await request(app).get(`/api/v1/tenders/${code}`);
    expect(det.status).toBe(200);
    expect(det.body.Comprador.NombreOrganismo).toBeTruthy();
    expect((await request(app).get('/api/v1/tenders/0000-0-XX00')).status).toBe(404);
  });

  it('looks up a supplier by RUT and validates the check digit', async () => {
    const ok = await request(app).get('/api/v1/suppliers/76.543.210-3');
    expect(ok.status).toBe(200);
    expect(ok.body.CodigoEmpresa).toBe('17793');
    expect((await request(app).get('/api/v1/suppliers/76.543.210-9')).status).toBe(400);
  });

  it('filters orders by supplier', async () => {
    const r = await request(app).get('/api/v1/purchase-orders?supplier=17793&perPage=200');
    expect(r.status).toBe(200);
    expect(r.body.total).toBeGreaterThan(0);
  });

  it('searches buyers', async () => {
    const r = await request(app).get('/api/v1/buyers?q=municipalidad');
    expect(r.status).toBe(200);
    expect(r.body.items.every((c: any) => c.NombreEmpresa.startsWith('Municipalidad'))).toBe(true);
  });

  it('translates Mercado Público errors into 502', async () => {
    vi.spyOn(source, 'getPurchaseOrder').mockRejectedValue(new MercadoPublicoError('Ticket no válido.', { code: 203, status: 500 }));
    const r = await request(app).get('/api/v1/purchase-orders/1-1-SE25');
    expect(r.status).toBe(502);
    // the official API's internal message (ticket status) is not leaked
    expect(JSON.stringify(r.body)).not.toContain('Ticket');
    expect(r.body.code).toBeUndefined();
  });

  it('removes personal contact data from the details', async () => {
    const list = await request(app).get('/api/v1/tenders?status=todos&perPage=1');
    const det = await request(app).get(`/api/v1/tenders/${list.body.items[0].CodigoExterno}`);
    expect(det.body.Comprador.NombreUsuario).toBeUndefined();
    expect(det.body.NombreResponsableContrato).toBeUndefined();
    expect(det.body.Comprador.NombreOrganismo).toBeTruthy();

    const orders = await request(app).get('/api/v1/purchase-orders?perPage=1');
    const po = await request(app).get(`/api/v1/purchase-orders/${orders.body.items[0].Codigo}`);
    expect(po.body.Proveedor.NombreContacto).toBeUndefined();
    expect(po.body.Proveedor.Nombre).toBeTruthy();
  });

  it('limits per IP the queries that spend quota, but not cache hits', async () => {
    const app2 = createApp({ service: new MercadoPublicoService(createMockSource()), newQueriesPerHour: 2, mockMode: true });
    expect((await request(app2).get('/api/v1/tenders/A-1-L125')).status).toBe(404); // miss 1
    expect((await request(app2).get('/api/v1/tenders/A-2-L125')).status).toBe(404); // miss 2
    expect((await request(app2).get('/api/v1/tenders/A-3-L125')).status).toBe(429); // blocked
  });

  it('sends Content-Security-Policy', async () => {
    const r = await request(app).get('/api/v1/health');
    expect(r.headers['content-security-policy']).toContain("default-src 'self'");
  });

  it('public /status only shows the percentage; with the token, the detail', async () => {
    const token = 'x'.repeat(32);
    const withToken = createApp({ service: new MercadoPublicoService(source), mockMode: true, adminToken: token });
    const pub = await request(withToken).get('/api/v1/status');
    expect(pub.body.quota).toEqual({ percent: expect.any(Number) });
    expect(pub.body.cache).toBeUndefined();
    const bad = await request(withToken).get('/api/v1/status').set('Authorization', 'Bearer other');
    expect(bad.body.cache).toBeUndefined();
    const admin = await request(withToken).get('/api/v1/status').set('Authorization', `Bearer ${token}`);
    expect(admin.body.quota.limit).toBeGreaterThan(0);
    expect(admin.body.cache).toBeDefined();
  });

  it('honors CORS only for allowed origins', async () => {
    const ok = await request(app).get('/api/v1/health').set('Origin', 'http://localhost:5173');
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    const no = await request(app).get('/api/v1/health').set('Origin', 'https://malicious.example');
    expect(no.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('without configured origins, CORS is enabled for nobody', async () => {
    const noCors = createApp({ service: new MercadoPublicoService(source), mockMode: true });
    const r = await request(noCors).get('/api/v1/health').set('Origin', 'https://anyone.example');
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('the CSP does not allow inline styles', async () => {
    const r = await request(app).get('/api/v1/health');
    expect(r.headers['content-security-policy']).toContain("style-src 'self';");
  });

  it('exposes the OpenAPI specification', async () => {
    const r = await request(app).get('/api/v1/openapi.json');
    expect(r.body.openapi).toBe('3.1.0');
  });

  describe('hardening against injections', () => {
    it('rejects RUTs with odd characters even if the check digit matches', async () => {
      for (const rut of ['<script>76123456-0', "76123456-0' OR 1=1--", '76.123.456-0;DROP']) {
        const r = await request(app).get(`/api/v1/suppliers/${encodeURIComponent(rut)}`);
        expect(r.status).toBe(400);
        expect(JSON.stringify(r.body)).not.toContain('<script>');
      }
    });

    it('rejects injection payloads in codes and filters', async () => {
      const payloads = ["1' OR '1'='1", '<img src=x onerror=alert(1)>', '../../etc/passwd', '{"$gt":""}'];
      for (const p of payloads) {
        const e = encodeURIComponent(p);
        expect((await request(app).get(`/api/v1/tenders/${e}`)).status).toBe(400);
        expect((await request(app).get(`/api/v1/tenders?buyer=${e}`)).status).toBe(400);
      }
      // duplicated or nested parameters (HPP / object injection)
      expect((await request(app).get('/api/v1/tenders?q=a&q=b')).status).toBe(400);
      // Express 5 does not turn 'buyer[$ne]' into an object: it stays an unknown key and is dropped
      const nested = await request(app).get('/api/v1/tenders?status=todos&buyer[$ne]=1&perPage=1');
      const normal = await request(app).get('/api/v1/tenders?status=todos&perPage=1');
      expect(nested.status).toBe(200);
      expect(nested.body.total).toBe(normal.body.total);
    });

    it('a badly encoded URL returns 400, not 500', async () => {
      const r = await request(app).get('/api/v1/tenders/%E0%A4%A');
      expect(r.status).toBe(400);
    });

    it('only accepts read methods', async () => {
      const r = await request(app).post('/api/v1/tenders').send({ a: 1 });
      expect(r.status).toBe(405);
      expect(r.headers.allow).toContain('GET');
    });

    it('sends Permissions-Policy and does not expose technology', async () => {
      const r = await request(app).get('/api/v1/health');
      expect(r.headers['permissions-policy']).toContain('camera=()');
      expect(r.headers['x-powered-by']).toBeUndefined();
      expect(r.headers['x-content-type-options']).toBe('nosniff');
    });

    it('blocks brute force on the admin token', async () => {
      const token = 'y'.repeat(32);
      const a = createApp({ service: new MercadoPublicoService(source), mockMode: true, adminToken: token });
      for (let i = 0; i < 10; i++) {
        expect((await request(a).get('/api/v1/status').set('Authorization', `Bearer attempt${i}`)).status).toBe(200);
      }
      const blocked = await request(a).get('/api/v1/status').set('Authorization', `Bearer ${token}`);
      expect(blocked.status).toBe(429);
    });

    it('ignores malformed Authorization headers', async () => {
      const token = 'z'.repeat(32);
      const a = createApp({ service: new MercadoPublicoService(source), mockMode: true, adminToken: token });
      const r = await request(a).get('/api/v1/status').set('Authorization', token);
      expect(r.body.cache).toBeUndefined();
    });
  });
});
