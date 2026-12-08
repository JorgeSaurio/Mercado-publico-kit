import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { MercadoPublicoError, QuotaExceededError, type PurchaseOrder, type Tender } from '@mp/sdk';
import { createApp } from '../src/app.js';
import type { Repository, Stored } from '../src/db.js';
import { createMockSource } from '../src/mock.js';
import { MercadoPublicoService } from '../src/service.js';

/** In-memory repository with the same interface as the Postgres one. */
function inMemoryRepo() {
  const tenders = new Map<string, { summary: Tender; detail?: Stored<Tender> }>();
  const orders = new Map<string, { summary: PurchaseOrder; detail?: Stored<PurchaseOrder> }>();
  const buyers = new Map<string, string>();
  const repo: Repository = {
    saveTenders: async (items) => items.forEach((t) => tenders.set(t.CodigoExterno, { ...tenders.get(t.CodigoExterno), summary: t })),
    saveTenderDetail: async (t) => void tenders.set(t.CodigoExterno, { summary: t, detail: { value: t, updatedAt: new Date() } }),
    tenderDetail: async (c) => tenders.get(c)?.detail ?? null,
    savePurchaseOrders: async (items) => items.forEach((o) => orders.set(o.Codigo, { ...orders.get(o.Codigo), summary: o })),
    savePurchaseOrderDetail: async (o) => void orders.set(o.Codigo, { summary: o, detail: { value: o, updatedAt: new Date() } }),
    purchaseOrderDetail: async (c) => orders.get(c)?.detail ?? null,
    saveBuyers: async (items) => items.forEach((c) => buyers.set(c.CodigoEmpresa, c.NombreEmpresa)),
    purgeOld: async () => 0,
    available: async () => true,
    close: async () => undefined,
  };
  return { repo, tenders, orders, buyers };
}

describe('history (Postgres) from the service', () => {
  it('stores the queried lists and details, already minimized', async () => {
    const source = createMockSource();
    const { repo, tenders, orders, buyers } = inMemoryRepo();
    const s = new MercadoPublicoService(source, { repo });

    const list = await s.searchTenders({ status: 'activas', page: 1, perPage: 5 });
    await s.searchPurchaseOrders({ page: 1, perPage: 5 });
    await s.buyers(undefined, 1, 5);
    const code = list.items[0]!.CodigoExterno;
    await s.tender(code);
    await s.waitForWrites();

    expect(tenders.size).toBe(list.total);
    expect(orders.size).toBeGreaterThan(0);
    expect(buyers.size).toBeGreaterThan(0);
    const stored = tenders.get(code)!.detail!.value;
    expect(stored.Comprador).toBeDefined();
    expect(stored.Comprador).not.toHaveProperty('NombreUsuario');
    expect(stored).not.toHaveProperty('EmailResponsablePago');
  });

  it('the history does not store supplier RUT or address', async () => {
    const source = createMockSource();
    const { repo, tenders, orders } = inMemoryRepo();
    const s = new MercadoPublicoService(source, { repo });
    vi.spyOn(source, 'getTender').mockResolvedValueOnce({
      CodigoExterno: 'A-1-LE26',
      Nombre: 'X',
      CodigoEstado: 8,
      Items: { Cantidad: 1, Listado: [{ Adjudicacion: { RutProveedor: '11.111.111-1', NombreProveedor: 'Juan Pérez' } }] },
    });
    vi.spyOn(source, 'getPurchaseOrder').mockResolvedValueOnce({
      Codigo: 'B-1-SE26',
      Nombre: 'Y',
      CodigoEstado: 6,
      Proveedor: { Codigo: '99', Nombre: 'Juan Pérez', RutSucursal: '11.111.111-1', Direccion: 'Calle 1' },
    });
    const live = await s.tender('A-1-LE26');
    await s.purchaseOrder('B-1-SE26');
    await s.waitForWrites();

    // the live response keeps the public record
    expect(live.value?.Items?.Listado[0]?.Adjudicacion?.RutProveedor).toBe('11.111.111-1');
    const award = tenders.get('A-1-LE26')!.detail!.value.Items!.Listado[0]!.Adjudicacion!;
    expect(award).toEqual({ NombreProveedor: 'Juan Pérez' });
    expect(orders.get('B-1-SE26')!.detail!.value.Proveedor).toEqual({ Codigo: '99', Nombre: 'Juan Pérez' });
  });

  it('RUT lookups do not go to the shared cache', async () => {
    const source = createMockSource();
    const s = new MercadoPublicoService(source);
    const spy = vi.spyOn(s.cache, 'get');
    await s.supplier('76.000.000-0').catch(() => undefined);
    expect(spy).not.toHaveBeenCalled();
  });

  it('a database error does not affect the response', async () => {
    const { repo } = inMemoryRepo();
    repo.saveTenders = async () => {
      throw new Error('db down');
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = new MercadoPublicoService(createMockSource(), { repo });
    const r = await s.searchTenders({ status: 'activas', page: 1, perPage: 5 });
    await s.waitForWrites();
    expect(r.items.length).toBe(5);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('serves the stored detail if the quota runs out or Mercado Público fails', async () => {
    const source = createMockSource();
    const { repo } = inMemoryRepo();
    const s = new MercadoPublicoService(source, { repo });
    const { items } = await s.searchTenders({ status: 'activas', page: 1, perPage: 2 });
    const [a, b] = items.map((t) => t.CodigoExterno) as [string, string];
    await s.tender(a);
    await s.tender(b);
    await s.waitForWrites();
    await s.cache.clear();

    const spy = vi.spyOn(source, 'getTender');
    spy.mockRejectedValueOnce(new QuotaExceededError(10));
    const r1 = await s.tender(a);
    expect(r1.value?.CodigoExterno).toBe(a);
    expect(r1.fromCache).toBe(true);

    spy.mockRejectedValueOnce(new MercadoPublicoError('down', { status: 503 }));
    expect((await s.tender(b)).value?.CodigoExterno).toBe(b);
  });

  it('does not hide client errors or invent data without a backup', async () => {
    const source = createMockSource();
    const { repo } = inMemoryRepo();
    const s = new MercadoPublicoService(source, { repo });
    const spy = vi.spyOn(source, 'getPurchaseOrder');
    spy.mockRejectedValueOnce(new QuotaExceededError(10));
    await expect(s.purchaseOrder('1-1-SE99')).rejects.toBeInstanceOf(QuotaExceededError);
    spy.mockRejectedValueOnce(new MercadoPublicoError('bad', { status: 400 }));
    await expect(s.purchaseOrder('1-1-SE99')).rejects.toBeInstanceOf(MercadoPublicoError);
  });

  it('/status with the token reports the database status', async () => {
    const { repo } = inMemoryRepo();
    const token = 'x'.repeat(32);
    const app = createApp({ service: new MercadoPublicoService(createMockSource(), { repo }), mockMode: true, adminToken: token });
    const r = await request(app).get('/api/v1/status').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    expect(r.body.db).toEqual({ available: true });
    expect(r.body.cache.type).toBe('memory');
  });
});
