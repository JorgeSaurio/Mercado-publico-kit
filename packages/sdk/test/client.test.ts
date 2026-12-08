import { describe, expect, it, vi } from 'vitest';
import {
  CuotaAgotadaError,
  MercadoPublicoClient,
  MercadoPublicoError,
  calcularDv,
  formatearFechaMP,
  formatearRut,
  validarRut,
} from '../src/index.js';

const ok = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const listado = (Listado: unknown[]) => ({ Cantidad: Listado.length, FechaCreacion: '', Version: 'v1', Listado });

function crear(fetchMock: typeof fetch, extra: Partial<ConstructorParameters<typeof MercadoPublicoClient>[0]> = {}) {
  return new MercadoPublicoClient({ ticket: 'TICKET-123', fetch: fetchMock, intervaloMinimoMs: 0, ...extra });
}

describe('utilidades', () => {
  it('formatea fechas al formato ddmmaaaa', () => {
    expect(formatearFechaMP('2024-02-03')).toBe('03022024');
    expect(formatearFechaMP('03022024')).toBe('03022024');
    expect(formatearFechaMP(new Date(2024, 11, 25))).toBe('25122024');
    expect(() => formatearFechaMP('2024-02-30')).toThrow(RangeError);
    expect(() => formatearFechaMP('ayer')).toThrow(RangeError);
  });

  it('valida y formatea RUT', () => {
    expect(calcularDv('70017820')).toBe('K');
    expect(validarRut('70.017.820-k')).toBe(true);
    expect(validarRut('70017820K')).toBe(true);
    expect(validarRut('70.017.820-1')).toBe(false);
    expect(formatearRut('70017820k')).toBe('70.017.820-K');
  });
});

describe('MercadoPublicoClient', () => {
  it('arma la URL con ticket y parámetros correctos', async () => {
    const fetchMock = vi.fn(async () => ok(listado([{ CodigoExterno: '1-1-L1', Nombre: 'X', CodigoEstado: 5 }])));
    const c = crear(fetchMock as any);
    await c.listarLicitaciones({ fecha: '2024-02-02', estado: 'adjudicada', codigoOrganismo: 6945 });
    const url = new URL(String((fetchMock.mock.calls[0] as any[])[0]));
    expect(url.pathname).toBe('/servicios/v1/publico/licitaciones.json');
    expect(url.searchParams.get('fecha')).toBe('02022024');
    expect(url.searchParams.get('estado')).toBe('adjudicada');
    expect(url.searchParams.get('CodigoOrganismo')).toBe('6945');
    expect(url.searchParams.get('ticket')).toBe('TICKET-123');
  });

  it('agrega la fecha de hoy si se filtra por organismo sin fecha', async () => {
    const fetchMock = vi.fn(async () => ok(listado([])));
    await crear(fetchMock as any).listarOrdenesCompra({ codigoProveedor: 17793 });
    const url = new URL(String((fetchMock.mock.calls[0] as any[])[0]));
    expect(url.searchParams.get('fecha')).toMatch(/^\d{8}$/);
  });

  it('devuelve null si una licitación no existe', async () => {
    const c = crear((async () => ok(listado([]))) as any);
    expect(await c.obtenerLicitacion('NO-EXISTE')).toBeNull();
  });

  it('convierte { Codigo, Mensaje } en MercadoPublicoError', async () => {
    const c = crear((async () => ok({ Codigo: 203, Mensaje: 'Ticket no válido.' }, 500)) as any, { reintentos: 0 });
    await expect(c.licitacionesActivas()).rejects.toMatchObject({ codigo: 203, message: 'Ticket no válido.' });
  });

  it('reintenta ante peticiones simultáneas y luego responde', async () => {
    let n = 0;
    const fetchMock = vi.fn(async () =>
      ++n === 1
        ? ok({ Codigo: 10500, Mensaje: 'Lo sentimos. Hemos detectado que existen peticiones simultáneas.' }, 500)
        : ok(listado([{ Codigo: 'OC-1', Nombre: 'Y', CodigoEstado: 6 }])),
    );
    const c = crear(fetchMock as any, { reintentos: 2 });
    const r = await c.listarOrdenesCompra();
    expect(r.Listado[0].Codigo).toBe('OC-1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('nunca ejecuta dos peticiones en paralelo', async () => {
    let enVuelo = 0;
    let maximo = 0;
    const fetchMock = vi.fn(async () => {
      enVuelo++;
      maximo = Math.max(maximo, enVuelo);
      await new Promise((r) => setTimeout(r, 10));
      enVuelo--;
      return ok(listado([]));
    });
    const c = crear(fetchMock as any);
    await Promise.all([c.licitacionesActivas(), c.listarOrdenesCompra(), c.obtenerLicitacion('A'), c.obtenerOrdenCompra('B')]);
    expect(maximo).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('corta al llegar al límite diario', async () => {
    const c = crear((async () => ok(listado([]))) as any, { limiteDiario: 2 });
    await c.licitacionesActivas();
    await c.licitacionesActivas();
    await expect(c.licitacionesActivas()).rejects.toBeInstanceOf(CuotaAgotadaError);
    expect(c.estadoCuota()).toMatchObject({ usadas: 2, restantes: 0 });
  });

  it('comparte la cuota entre instancias con almacenCuota', async () => {
    const usadasPorDia = new Map<string, number>();
    const almacenCuota = {
      incrementar: async (dia: string) => {
        const n = (usadasPorDia.get(dia) ?? 0) + 1;
        usadasPorDia.set(dia, n);
        return n;
      },
      leer: async (dia: string) => usadasPorDia.get(dia) ?? 0,
    };
    const fetchMock = vi.fn(async () => ok(listado([])));
    const a = crear(fetchMock as any, { limiteDiario: 3, almacenCuota });
    const b = crear(fetchMock as any, { limiteDiario: 3, almacenCuota });
    await a.licitacionesActivas();
    await b.licitacionesActivas();
    await a.licitacionesActivas();
    // la cuarta, en otra instancia, ya supera el límite compartido y no llega a la API
    await expect(b.licitacionesActivas()).rejects.toBeInstanceOf(CuotaAgotadaError);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(await b.sincronizarCuota()).toMatchObject({ limite: 3, restantes: 0 });
  });

  it('abre el circuito tras caídas seguidas y deja de gastar cuota', async () => {
    const fetchMock = vi.fn(async () => ok({ error: 'caída' }, 503));
    const c = crear(fetchMock as any, { reintentos: 0, circuito: { fallos: 3, pausaMs: 60_000 } });
    for (let i = 0; i < 3; i++) await expect(c.licitacionesActivas()).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // circuito abierto: falla al instante, sin llamar a la API ni gastar cuota
    await expect(c.licitacionesActivas()).rejects.toThrow(/no está respondiendo/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(c.estadoCuota().usadas).toBe(3);
  });

  it('medio-abierto: una sola petición de prueba por apertura y pausa exponencial', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const fetchMock = vi.fn(async () => ok({ error: 'caída' }, 503));
      const c = crear(fetchMock as any, { reintentos: 0, circuito: { fallos: 3, pausaMs: 1_000, pausaMaxMs: 4_000 } });
      for (let i = 0; i < 3; i++) await c.licitacionesActivas().catch(() => undefined);
      expect(fetchMock).toHaveBeenCalledTimes(3); // abre tras 3 caídas

      const aperturas: number[] = [];
      for (const pausa of [1_000, 2_000, 4_000, 4_000]) {
        await expect(c.licitacionesActivas()).rejects.toThrow(/no está respondiendo/); // abierto: 0 llamadas
        vi.setSystemTime(Date.now() + pausa - 1);
        await expect(c.licitacionesActivas()).rejects.toThrow(/no está respondiendo/); // aún dentro de la pausa
        vi.setSystemTime(Date.now() + 1);
        const antes = fetchMock.mock.calls.length;
        await c.licitacionesActivas().catch(() => undefined); // prueba: falla y reabre
        await c.licitacionesActivas().catch(() => undefined); // ya abierto de nuevo
        aperturas.push(fetchMock.mock.calls.length - antes);
      }
      expect(aperturas).toEqual([1, 1, 1, 1]); // 1 llamada por apertura; pausas 1 s, 2 s, 4 s y tope 4 s

      // si la API vuelve, la prueba tiene éxito y el circuito se cierra del todo
      fetchMock.mockImplementation(async () => ok(listado([])));
      vi.setSystemTime(Date.now() + 4_000);
      await expect(c.licitacionesActivas()).resolves.toBeDefined();
      fetchMock.mockImplementation(async () => ok({ error: 'caída' }, 503));
      await c.licitacionesActivas().catch(() => undefined);
      await c.licitacionesActivas().catch(() => undefined);
      // cerrado: vuelven a hacer falta 3 caídas para abrir
      await expect(c.licitacionesActivas()).rejects.toMatchObject({ status: 503 });
      expect(fetchMock.mock.calls.length).toBe(3 + 4 + 1 + 3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('el circuito corta también los reintentos en curso', async () => {
    const fetchMock = vi.fn(async () => ok({ error: 'caída' }, 503));
    const c = crear(fetchMock as any, { reintentos: 3, circuito: { fallos: 2, pausaMs: 60_000 } });
    await expect(c.licitacionesActivas()).rejects.toThrow(/no está respondiendo/);
    expect(fetchMock).toHaveBeenCalledTimes(2); // sin circuito habrían sido 4
  });

  it('un error de la consulta (4xx) no abre el circuito', async () => {
    let n = 0;
    const c = crear((async () => (++n <= 5 ? ok({ Codigo: 400, Mensaje: 'Parámetro inválido' }, 400) : ok(listado([])))) as any, {
      circuito: { fallos: 2 },
    });
    for (let i = 0; i < 5; i++) await expect(c.licitacionesActivas()).rejects.toBeInstanceOf(MercadoPublicoError);
    await expect(c.licitacionesActivas()).resolves.toMatchObject({ Listado: [] });
  });

  it('rechaza al instante cuando la cola está llena', async () => {
    let soltar!: () => void;
    const bloqueo = new Promise<void>((r) => (soltar = r));
    const fetchMock = vi.fn(async () => {
      await bloqueo;
      return ok(listado([]));
    });
    const c = crear(fetchMock as any, { maxCola: 2 });
    const p1 = c.licitacionesActivas();
    const p2 = c.licitacionesActivas();
    await expect(c.licitacionesActivas()).rejects.toMatchObject({ status: 503 });
    soltar();
    await Promise.all([p1, p2]);
    await expect(c.licitacionesActivas()).resolves.toBeDefined(); // la cola se vació
  });

  it('el error de RUT inválido no incluye el RUT', async () => {
    const c = crear((async () => ok({})) as any);
    const e = await c.buscarProveedor('12.345.678-0').catch((x) => x);
    expect(e).toBeInstanceOf(MercadoPublicoError);
    expect(e.message).not.toContain('12.345.678');
  });

  it('si el almacén pierde la clave, lo gastado localmente sigue contando', async () => {
    let total = 0;
    const almacenCuota = { incrementar: async () => ++total, leer: async () => total };
    const c = crear((async () => ok(listado([]))) as any, { limiteDiario: 2, almacenCuota });
    await c.licitacionesActivas();
    await c.licitacionesActivas();
    total = 0; // Redis expulsó o reinició la clave
    await expect(c.licitacionesActivas()).rejects.toBeInstanceOf(CuotaAgotadaError);
  });

  it('si almacenCuota falla sigue con el contador local', async () => {
    const almacenCuota = {
      incrementar: async () => {
        throw new Error('redis caído');
      },
      leer: async () => {
        throw new Error('redis caído');
      },
    };
    const c = crear((async () => ok(listado([]))) as any, { limiteDiario: 1, almacenCuota });
    await c.licitacionesActivas();
    await expect(c.licitacionesActivas()).rejects.toBeInstanceOf(CuotaAgotadaError);
    expect(await c.sincronizarCuota()).toMatchObject({ usadas: 1 });
  });

  it('busca proveedor enviando el RUT con puntos y guion', async () => {
    const fetchMock = vi.fn(async () =>
      ok({ Cantidad: 1, FechaCreacion: '', listaEmpresas: [{ CodigoEmpresa: '17793', NombreEmpresa: 'ACME' }] }),
    );
    const r = await crear(fetchMock as any).buscarProveedor('70017820K');
    const url = new URL(String((fetchMock.mock.calls[0] as any[])[0]));
    expect(url.searchParams.get('rutempresaproveedor')).toBe('70.017.820-k');
    expect(r?.CodigoEmpresa).toBe('17793');
  });

  it('rechaza RUT inválido sin gastar cuota', async () => {
    const fetchMock = vi.fn();
    const c = crear(fetchMock as any);
    await expect(c.buscarProveedor('11.111.111-2')).rejects.toBeInstanceOf(MercadoPublicoError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('no filtra el ticket en los logs', async () => {
    const logs: string[] = [];
    const c = crear((async () => ok(listado([]))) as any, { onPeticion: (i) => logs.push(i.url) });
    await c.licitacionesActivas();
    expect(logs[0]).not.toContain('TICKET-123');
    expect(logs[0]).toContain('ticket=***');
  });

  it('oculta el ticket si la API lo repite en el mensaje de error', async () => {
    const c = crear((async () => ok({ Codigo: 203, Mensaje: 'Ticket TICKET-123 no válido.' }, 500)) as any, { reintentos: 0 });
    await expect(c.licitacionesActivas()).rejects.toMatchObject({ message: 'Ticket *** no válido.' });
  });
});
