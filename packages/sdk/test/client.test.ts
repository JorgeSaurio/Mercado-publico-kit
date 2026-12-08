import { describe, expect, it, vi } from 'vitest';
import {
  MercadoPublicoClient,
  MercadoPublicoError,
  QuotaExceededError,
  computeRutCheckDigit,
  formatMpDate,
  formatRut,
  isValidRut,
} from '../src/index.js';

const ok = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const list = (Listado: unknown[]) => ({ Cantidad: Listado.length, FechaCreacion: '', Version: 'v1', Listado });

function create(fetchMock: typeof fetch, extra: Partial<ConstructorParameters<typeof MercadoPublicoClient>[0]> = {}) {
  return new MercadoPublicoClient({ ticket: 'TICKET-123', fetch: fetchMock, minIntervalMs: 0, ...extra });
}

describe('utilities', () => {
  it('formats dates as ddmmyyyy', () => {
    expect(formatMpDate('2024-02-03')).toBe('03022024');
    expect(formatMpDate('03022024')).toBe('03022024');
    expect(formatMpDate(new Date(2024, 11, 25))).toBe('25122024');
    expect(() => formatMpDate('2024-02-30')).toThrow(RangeError);
    expect(() => formatMpDate('yesterday')).toThrow(RangeError);
  });

  it('validates and formats RUTs', () => {
    expect(computeRutCheckDigit('70017820')).toBe('K');
    expect(isValidRut('70.017.820-k')).toBe(true);
    expect(isValidRut('70017820K')).toBe(true);
    expect(isValidRut('70.017.820-1')).toBe(false);
    expect(formatRut('70017820k')).toBe('70.017.820-K');
  });
});

describe('MercadoPublicoClient', () => {
  it('builds the URL with the ticket and the right parameters', async () => {
    const fetchMock = vi.fn(async () => ok(list([{ CodigoExterno: '1-1-L1', Nombre: 'X', CodigoEstado: 5 }])));
    const c = create(fetchMock as any);
    await c.listTenders({ date: '2024-02-02', status: 'adjudicada', buyerCode: 6945 });
    const url = new URL(String((fetchMock.mock.calls[0] as any[])[0]));
    expect(url.pathname).toBe('/servicios/v1/publico/licitaciones.json');
    expect(url.searchParams.get('fecha')).toBe('02022024');
    expect(url.searchParams.get('estado')).toBe('adjudicada');
    expect(url.searchParams.get('CodigoOrganismo')).toBe('6945');
    expect(url.searchParams.get('ticket')).toBe('TICKET-123');
  });

  it("adds today's date when filtering by supplier without a date", async () => {
    const fetchMock = vi.fn(async () => ok(list([])));
    await create(fetchMock as any).listPurchaseOrders({ supplierCode: 17793 });
    const url = new URL(String((fetchMock.mock.calls[0] as any[])[0]));
    expect(url.searchParams.get('fecha')).toMatch(/^\d{8}$/);
  });

  it('returns null when a tender does not exist', async () => {
    const c = create((async () => ok(list([]))) as any);
    expect(await c.getTender('DOES-NOT-EXIST')).toBeNull();
  });

  it('turns { Codigo, Mensaje } into MercadoPublicoError', async () => {
    const c = create((async () => ok({ Codigo: 203, Mensaje: 'Ticket no válido.' }, 500)) as any, { retries: 0 });
    await expect(c.activeTenders()).rejects.toMatchObject({ code: 203, message: 'Ticket no válido.' });
  });

  it('retries on simultaneous requests and then answers', async () => {
    let n = 0;
    const fetchMock = vi.fn(async () =>
      ++n === 1
        ? ok({ Codigo: 10500, Mensaje: 'Lo sentimos. Hemos detectado que existen peticiones simultáneas.' }, 500)
        : ok(list([{ Codigo: 'OC-1', Nombre: 'Y', CodigoEstado: 6 }])),
    );
    const c = create(fetchMock as any, { retries: 2 });
    const r = await c.listPurchaseOrders();
    expect(r.Listado[0].Codigo).toBe('OC-1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never runs two requests in parallel', async () => {
    let inFlight = 0;
    let max = 0;
    const fetchMock = vi.fn(async () => {
      inFlight++;
      max = Math.max(max, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return ok(list([]));
    });
    const c = create(fetchMock as any);
    await Promise.all([c.activeTenders(), c.listPurchaseOrders(), c.getTender('A'), c.getPurchaseOrder('B')]);
    expect(max).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('stops at the daily limit', async () => {
    const c = create((async () => ok(list([]))) as any, { dailyLimit: 2 });
    await c.activeTenders();
    await c.activeTenders();
    await expect(c.activeTenders()).rejects.toBeInstanceOf(QuotaExceededError);
    expect(c.quotaStatus()).toMatchObject({ used: 2, remaining: 0 });
  });

  it('shares the quota between instances with quotaStore', async () => {
    const usedPerDay = new Map<string, number>();
    const quotaStore = {
      increment: async (day: string) => {
        const n = (usedPerDay.get(day) ?? 0) + 1;
        usedPerDay.set(day, n);
        return n;
      },
      read: async (day: string) => usedPerDay.get(day) ?? 0,
    };
    const fetchMock = vi.fn(async () => ok(list([])));
    const a = create(fetchMock as any, { dailyLimit: 3, quotaStore });
    const b = create(fetchMock as any, { dailyLimit: 3, quotaStore });
    await a.activeTenders();
    await b.activeTenders();
    await a.activeTenders();
    // the fourth, on another instance, already exceeds the shared limit and never reaches the API
    await expect(b.activeTenders()).rejects.toBeInstanceOf(QuotaExceededError);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(await b.syncQuota()).toMatchObject({ limit: 3, remaining: 0 });
  });

  it('opens the circuit after consecutive outages and stops spending quota', async () => {
    const fetchMock = vi.fn(async () => ok({ error: 'down' }, 503));
    const c = create(fetchMock as any, { retries: 0, circuit: { failures: 3, pauseMs: 60_000 } });
    for (let i = 0; i < 3; i++) await expect(c.activeTenders()).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // open circuit: fails immediately, without calling the API or spending quota
    await expect(c.activeTenders()).rejects.toThrow(/not responding/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(c.quotaStatus().used).toBe(3);
  });

  it('half-open: a single probe request per opening and exponential pause', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const fetchMock = vi.fn(async () => ok({ error: 'down' }, 503));
      const c = create(fetchMock as any, { retries: 0, circuit: { failures: 3, pauseMs: 1_000, maxPauseMs: 4_000 } });
      for (let i = 0; i < 3; i++) await c.activeTenders().catch(() => undefined);
      expect(fetchMock).toHaveBeenCalledTimes(3); // opens after 3 outages

      const openings: number[] = [];
      for (const pause of [1_000, 2_000, 4_000, 4_000]) {
        await expect(c.activeTenders()).rejects.toThrow(/not responding/); // open: 0 calls
        vi.setSystemTime(Date.now() + pause - 1);
        await expect(c.activeTenders()).rejects.toThrow(/not responding/); // still within the pause
        vi.setSystemTime(Date.now() + 1);
        const before = fetchMock.mock.calls.length;
        await c.activeTenders().catch(() => undefined); // probe: fails and reopens
        await c.activeTenders().catch(() => undefined); // already open again
        openings.push(fetchMock.mock.calls.length - before);
      }
      expect(openings).toEqual([1, 1, 1, 1]); // 1 call per opening; pauses 1 s, 2 s, 4 s and capped at 4 s

      // if the API comes back, the probe succeeds and the circuit closes completely
      fetchMock.mockImplementation(async () => ok(list([])));
      vi.setSystemTime(Date.now() + 4_000);
      await expect(c.activeTenders()).resolves.toBeDefined();
      fetchMock.mockImplementation(async () => ok({ error: 'down' }, 503));
      await c.activeTenders().catch(() => undefined);
      await c.activeTenders().catch(() => undefined);
      // closed: 3 outages are needed again to open it
      await expect(c.activeTenders()).rejects.toMatchObject({ status: 503 });
      expect(fetchMock.mock.calls.length).toBe(3 + 4 + 1 + 3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the circuit also cuts retries in progress', async () => {
    const fetchMock = vi.fn(async () => ok({ error: 'down' }, 503));
    const c = create(fetchMock as any, { retries: 3, circuit: { failures: 2, pauseMs: 60_000 } });
    await expect(c.activeTenders()).rejects.toThrow(/not responding/);
    expect(fetchMock).toHaveBeenCalledTimes(2); // without the circuit it would have been 4
  });

  it('a query error (4xx) does not open the circuit', async () => {
    let n = 0;
    const c = create((async () => (++n <= 5 ? ok({ Codigo: 400, Mensaje: 'Parámetro inválido' }, 400) : ok(list([])))) as any, {
      circuit: { failures: 2 },
    });
    for (let i = 0; i < 5; i++) await expect(c.activeTenders()).rejects.toBeInstanceOf(MercadoPublicoError);
    await expect(c.activeTenders()).resolves.toMatchObject({ Listado: [] });
  });

  it('rejects immediately when the queue is full', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchMock = vi.fn(async () => {
      await gate;
      return ok(list([]));
    });
    const c = create(fetchMock as any, { maxQueue: 2 });
    const p1 = c.activeTenders();
    const p2 = c.activeTenders();
    await expect(c.activeTenders()).rejects.toMatchObject({ status: 503 });
    release();
    await Promise.all([p1, p2]);
    await expect(c.activeTenders()).resolves.toBeDefined(); // the queue drained
  });

  it('the invalid RUT error does not include the RUT', async () => {
    const c = create((async () => ok({})) as any);
    const e = await c.findSupplier('12.345.678-0').catch((x) => x);
    expect(e).toBeInstanceOf(MercadoPublicoError);
    expect(e.message).not.toContain('12.345.678');
  });

  it('if the store loses the key, what was spent locally still counts', async () => {
    let total = 0;
    const quotaStore = { increment: async () => ++total, read: async () => total };
    const c = create((async () => ok(list([]))) as any, { dailyLimit: 2, quotaStore });
    await c.activeTenders();
    await c.activeTenders();
    total = 0; // Redis evicted or reset the key
    await expect(c.activeTenders()).rejects.toBeInstanceOf(QuotaExceededError);
  });

  it('if quotaStore fails it keeps the local counter', async () => {
    const quotaStore = {
      increment: async () => {
        throw new Error('redis down');
      },
      read: async () => {
        throw new Error('redis down');
      },
    };
    const c = create((async () => ok(list([]))) as any, { dailyLimit: 1, quotaStore });
    await c.activeTenders();
    await expect(c.activeTenders()).rejects.toBeInstanceOf(QuotaExceededError);
    expect(await c.syncQuota()).toMatchObject({ used: 1 });
  });

  it('looks up a supplier sending the RUT with dots and a dash', async () => {
    const fetchMock = vi.fn(async () =>
      ok({ Cantidad: 1, FechaCreacion: '', listaEmpresas: [{ CodigoEmpresa: '17793', NombreEmpresa: 'ACME' }] }),
    );
    const r = await create(fetchMock as any).findSupplier('70017820K');
    const url = new URL(String((fetchMock.mock.calls[0] as any[])[0]));
    expect(url.searchParams.get('rutempresaproveedor')).toBe('70.017.820-k');
    expect(r?.CodigoEmpresa).toBe('17793');
  });

  it('rejects an invalid RUT without spending quota', async () => {
    const fetchMock = vi.fn();
    const c = create(fetchMock as any);
    await expect(c.findSupplier('11.111.111-2')).rejects.toBeInstanceOf(MercadoPublicoError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not leak the ticket into the logs', async () => {
    const logs: string[] = [];
    const c = create((async () => ok(list([]))) as any, { onRequest: (i) => logs.push(i.url) });
    await c.activeTenders();
    expect(logs[0]).not.toContain('TICKET-123');
    expect(logs[0]).toContain('ticket=***');
  });

  it('hides the ticket if the API repeats it in the error message', async () => {
    const c = create((async () => ok({ Codigo: 203, Mensaje: 'Ticket TICKET-123 no válido.' }, 500)) as any, { retries: 0 });
    await expect(c.activeTenders()).rejects.toMatchObject({ message: 'Ticket *** no válido.' });
  });
});
