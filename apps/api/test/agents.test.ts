import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Tender } from '@mp/sdk';
import {
  AgentsError,
  HttpAgentsClient,
  TenderAnalyzer,
  tenderForAnalysis,
  type AgentsClient,
  type AnalysisResult,
} from '../src/agents.js';
import { createApp, type AppOptions } from '../src/app.js';
import { MemoryCache } from '../src/cache.js';
import { createMockSource } from '../src/mock.js';
import { MercadoPublicoService } from '../src/service.js';

const tender = (code: string, extra: Partial<Tender> = {}): Tender => ({
  CodigoExterno: code,
  Nombre: 'Compra de resmas de papel',
  CodigoEstado: 5,
  Descripcion: 'Papel carta',
  Comprador: {
    NombreOrganismo: 'Municipalidad de Ejemplo',
    RegionUnidad: 'Región de Ejemplo',
    NombreUsuario: 'Persona Funcionaria',
    RutUsuario: '11.111.111-1',
  },
  NombreResponsableContrato: 'Otra Persona',
  EmailResponsableContrato: 'persona@example.com',
  FonoResponsableContrato: '+56 9 1234 5678',
  Fechas: { FechaCierre: '2026-12-20T15:00:00', FechaAdjudicacion: null },
  EsRenovable: 0,
  Items: { Cantidad: 1, Listado: [{ NombreProducto: 'Papel', Cantidad: 500, UnidadMedida: 'Resma' }] },
  ...extra,
});

const RESULT: AnalysisResult = {
  analysis: { summary: 'Paper purchase', complexity: 'low' },
  provider: 'deepseek',
  model: 'deepseek-chat',
  generated_at: '2026-12-08T12:00:00+00:00',
  usage: { input_tokens: 100, output_tokens: 50 },
};

function app(extra: Partial<AppOptions> = {}, client?: AgentsClient) {
  const source = createMockSource();
  vi.spyOn(source, 'getTender').mockImplementation(async (c: string) => (c.startsWith('0000') ? null : tender(c)));
  const fake = client ?? { analyzeTender: vi.fn(async () => RESULT) };
  const analyzer = new TenderAnalyzer(fake, new MemoryCache());
  return {
    client: fake,
    app: createApp({ service: new MercadoPublicoService(source), mockMode: true, trustProxy: '1', analyzer, ...extra }),
  };
}

describe('tenderForAnalysis', () => {
  it('sends only public fields: no officials, emails, phones or RUTs', () => {
    const data = tenderForAnalysis(tender('1-1-L126'));
    const json = JSON.stringify(data);
    for (const forbidden of ['Persona Funcionaria', '11.111.111-1', 'Otra Persona', 'persona@example.com', '1234 5678']) {
      expect(json).not.toContain(forbidden);
    }
    expect(data).toMatchObject({ code: '1-1-L126', buyer: 'Municipalidad de Ejemplo', renewable: false });
    expect(data.dates).toEqual({ FechaCierre: '2026-12-20T15:00:00' });
    expect(data.items[0]).toEqual({ product: 'Papel', quantity: 500, unit: 'Resma' });
  });

  it('trims texts and lists to the caps the agents service accepts', () => {
    const many = Array.from({ length: 600 }, () => ({ NombreProducto: 'x', Descripcion: 'd'.repeat(5_000) }));
    const data = tenderForAnalysis(
      tender('1-1-L126', { Descripcion: 'a'.repeat(30_000), Nombre: 'n'.repeat(900), Items: { Cantidad: 600, Listado: many } }),
    );
    expect(data.description).toHaveLength(20_000);
    expect(data.name).toHaveLength(500);
    expect(data.items.length).toBeLessThanOrEqual(100);
    expect(data.items[0]!.description).toHaveLength(500);
  });

  it('bounds the cost: total character budget, trimming items first (#24)', () => {
    const many = Array.from({ length: 100 }, () => ({ NombreProducto: 'p'.repeat(500), Descripcion: 'd'.repeat(500) }));
    const data = tenderForAnalysis(tender('1-1-L126', { Descripcion: 'a'.repeat(30_000), Items: { Cantidad: 100, Listado: many } }));
    const total = (data.description?.length ?? 0) + data.items.reduce((s, i) => s + (i.product?.length ?? 0) + (i.description?.length ?? 0), 0);
    expect(data.description).toHaveLength(20_000);
    expect(total).toBeLessThanOrEqual(60_000);
    expect(data.items.length).toBeLessThan(100);
    // Body well under the Python service's 400 KB limit
    expect(Buffer.byteLength(JSON.stringify({ tender: data }))).toBeLessThan(400_000);
  });

  it('does not split emojis when trimming (a lone surrogate broke that tender analysis) (#24)', () => {
    const data = tenderForAnalysis(tender('1-1-L126', { Nombre: `${'n'.repeat(498)}😀😀😀` }));
    expect(data.name).toBe(`${'n'.repeat(498)}😀…`);
    expect(JSON.stringify(data)).not.toMatch(/\\ud8[0-9a-f]{2}(?!\\udc)/i);
    expect(() => new TextEncoder().encode(data.name)).not.toThrow();
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(data.name)).toBe(false);
  });

  it('masks emails, phones and RUTs in free text, before computing the fingerprint (#24)', () => {
    const text =
      'Consultas a juan.perez@muni.cl o al +56 9 1234 5678, (2) 2345 6789, 56-2-2345-6789 o 9 8765 4321. Responsable RUT 12.345.678-9. Monto 15000000, 1.500.000 y 2.000 unidades.';
    const data = tenderForAnalysis(
      tender('1-1-L126', { Descripcion: text, Items: { Cantidad: 1, Listado: [{ NombreProducto: 'x', Descripcion: 'contacto 11.111.111-K' }] } }),
    );
    expect(data.description).toBe(
      'Consultas a [email] o al [phone], [phone], [phone] o [phone]. Responsable RUT [rut]. Monto 15000000, 1.500.000 y 2.000 unidades.',
    );
    expect(data.items[0]!.description).toBe('contacto [rut]');
  });

  it('a 9-digit amount starting with 9 is not mistaken for a mobile number', () => {
    const data = tenderForAnalysis(tender('1-1-L126', { Descripcion: 'Presupuesto 950000000. Fono: 912345678, cel 987654321.' }));
    expect(data.description).toBe('Presupuesto 950000000. Fono: [phone], cel [phone].');
  });
});

describe('GET /tenders/:code/analysis', () => {
  it('404 if analysis is not enabled, and /health reports it', async () => {
    const a = createApp({ service: new MercadoPublicoService(createMockSource()), mockMode: true });
    expect((await request(a).get('/api/v1/health')).body.analysis).toBe(false);
    expect((await request(a).get('/api/v1/tenders/1-1-L126/analysis')).status).toBe(404);
  });

  it('analyzes, and the second time it comes from cache without calling the service', async () => {
    const { app: a, client } = app();
    expect((await request(a).get('/api/v1/health')).body.analysis).toBe(true);
    const r1 = await request(a).get('/api/v1/tenders/1-1-L126/analysis');
    expect(r1.status).toBe(200);
    expect(r1.body).toMatchObject({ analysis: { complexity: 'low' }, provider: 'deepseek', fromCache: false });
    expect(r1.headers['x-analysis-cache']).toBe('MISS');
    const r2 = await request(a).get('/api/v1/tenders/1-1-L126/analysis');
    expect(r2.headers['x-analysis-cache']).toBe('HIT');
    expect(r2.body.fromCache).toBe(true);
    expect(client.analyzeTender).toHaveBeenCalledTimes(1);
  });

  it('switching provider or model does not serve the previous analysis', async () => {
    let identity = 'deepseek/deepseek-chat';
    const client = { analyzeTender: vi.fn(async () => RESULT), identity: vi.fn(async () => identity) };
    const { app: a } = app({}, client);
    await request(a).get('/api/v1/tenders/1-1-L126/analysis');
    expect((await request(a).get('/api/v1/tenders/1-1-L126/analysis')).headers['x-analysis-cache']).toBe('HIT');
    identity = 'openai/gpt-5';
    expect((await request(a).get('/api/v1/tenders/1-1-L126/analysis')).headers['x-analysis-cache']).toBe('MISS');
    expect(client.analyzeTender).toHaveBeenCalledTimes(2);
  });

  it('404 if the tender does not exist, without calling the model', async () => {
    const { app: a, client } = app();
    expect((await request(a).get('/api/v1/tenders/0000-1-L126/analysis')).status).toBe(404);
    expect(client.analyzeTender).not.toHaveBeenCalled();
  });

  it('the per-IP limit only counts analyses that called the model', async () => {
    const { app: a } = app({ analysisPerHour: 2 });
    const codes: number[] = [];
    for (const c of ['1-1-L126', '1-1-L126', '1-1-L126', '1-2-L126', '1-3-L126']) {
      codes.push((await request(a).get(`/api/v1/tenders/${c}/analysis`)).status);
    }
    // Repeats come from cache and do not count; the third new analysis is rejected
    expect(codes).toEqual([200, 200, 200, 200, 429]);
  });

  it('the global budget stops traffic even if each analysis comes from another IP', async () => {
    const { app: a } = app({ analysisPerHour: 100, analysisGlobalPerHour: 2 });
    const codes: number[] = [];
    for (let i = 1; i <= 3; i++) {
      codes.push((await request(a).get(`/api/v1/tenders/1-${i}-L126/analysis`).set('X-Forwarded-For', `198.51.100.${i}`)).status);
    }
    expect(codes).toEqual([200, 200, 429]);
  });

  it('global daily spending cap (#24)', async () => {
    const { app: a } = app({ analysisPerHour: 100, analysisGlobalPerHour: 100, analysisGlobalPerDay: 2 });
    const codes: number[] = [];
    for (let i = 1; i <= 3; i++) codes.push((await request(a).get(`/api/v1/tenders/1-${i}-L126/analysis`)).status);
    expect(codes).toEqual([200, 200, 429]);
  });

  it('analysis 429s do not consume the Mercado Público query budget (#24)', async () => {
    const { app: a } = app({ analysisPerHour: 1, newQueriesPerHour: 3 });
    const codes: number[] = [];
    // 1 new analysis (spends 1 MP query) and then several 429s from the analysis limit
    for (let i = 1; i <= 5; i++) codes.push((await request(a).get(`/api/v1/tenders/1-${i}-L126/analysis`)).status);
    expect(codes).toEqual([200, 429, 429, 429, 429]);
    // Without the fix, the 429s would have exhausted costLimit and these would also be 429
    expect((await request(a).get('/api/v1/tenders/2-1-L126')).status).toBe(200);
    expect((await request(a).get('/api/v1/tenders/2-2-L126')).status).toBe(200);
  });

  it('translates agents service errors', async () => {
    const client = { analyzeTender: vi.fn(async () => Promise.reject(new AgentsError(503, 'busy', 15))) };
    const { app: a } = app({}, client);
    const r = await request(a).get('/api/v1/tenders/1-1-L126/analysis');
    expect(r.status).toBe(503);
    expect(r.headers['retry-after']).toBe('15');
    expect(r.body).toEqual({ error: 'busy' });
  });

  it('validates the code before querying', async () => {
    const { app: a, client } = app();
    expect((await request(a).get('/api/v1/tenders/%3Cscript%3E/analysis')).status).toBe(400);
    expect(client.analyzeTender).not.toHaveBeenCalled();
  });
});

describe('HttpAgentsClient', () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

  async function startServer(respond: (req: IncomingMessage, body: string) => { status: number; body?: unknown; headers?: Record<string, string> }) {
    const received: { req: IncomingMessage; body: string }[] = [];
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ req, body });
        const r = respond(req, body);
        res.writeHead(r.status, { 'content-type': 'application/json', ...r.headers });
        res.end(JSON.stringify(r.body ?? { error: 'internal detail that must not leak' }));
      });
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    const { port } = server!.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, received };
  }

  it('sends the token and the tender', async () => {
    const { url, received } = await startServer(() => ({ status: 200, body: RESULT }));
    const r = await new HttpAgentsClient(url, 'k'.repeat(40)).analyzeTender(tenderForAnalysis(tender('1-1-L126')));
    expect(r.model).toBe('deepseek-chat');
    expect(received[0]!.req.url).toBe('/v1/analysis/tender');
    expect(received[0]!.req.headers.authorization).toBe(`Bearer ${'k'.repeat(40)}`);
    expect(JSON.parse(received[0]!.body).tender.code).toBe('1-1-L126');
  });

  it.each([
    [422, 422],
    [503, 503],
    [504, 504],
    [401, 502],
    [500, 502],
  ])('response %i → AgentsError %i without leaking the internal detail', async (got, expected) => {
    const { url } = await startServer(() => ({ status: got, headers: { 'retry-after': '20' } }));
    const err = await new HttpAgentsClient(url, 'k'.repeat(40)).analyzeTender(tenderForAnalysis(tender('1-1-L126'))).catch((e) => e);
    expect(err).toBeInstanceOf(AgentsError);
    expect(err.status).toBe(expected);
    expect(err.message).not.toContain('internal detail');
    if (got === 503) expect(err.retryAfterSec).toBe(20);
  });

  it('identity comes from /health and survives the service going down', async () => {
    let up = true;
    const { url, received } = await startServer((req) =>
      up && req.url === '/health' ? { status: 200, body: { ok: true, provider: 'kimi', model: 'kimi-k2' } } : { status: 500 },
    );
    const c = new HttpAgentsClient(url, 'k'.repeat(40));
    expect(await c.identity()).toBe('kimi/kimi-k2');
    expect(await c.identity()).toBe('kimi/kimi-k2');
    expect(received).toHaveLength(1); // refreshed at most once a minute
    up = false;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    expect(await c.identity()).toBe('kimi/kimi-k2');
    vi.restoreAllMocks();
  });

  it('no connection → 503', async () => {
    const err = await new HttpAgentsClient('http://127.0.0.1:1', 'k'.repeat(40))
      .analyzeTender(tenderForAnalysis(tender('1-1-L126')))
      .catch((e) => e);
    expect(err).toBeInstanceOf(AgentsError);
    expect(err.status).toBe(503);
  });
});
