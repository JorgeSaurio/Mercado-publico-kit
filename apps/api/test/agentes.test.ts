import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Licitacion } from '@mp/sdk';
import {
  AgentesError,
  AnalizadorLicitaciones,
  ClienteAgentesHttp,
  licitacionParaAnalisis,
  type ClienteAgentes,
  type ResultadoAnalisis,
} from '../src/agentes.js';
import { crearApp, type OpcionesApp } from '../src/app.js';
import { CacheMemoria } from '../src/cache.js';
import { crearFuenteMock } from '../src/mock.js';
import { ServicioMercadoPublico } from '../src/servicio.js';

const lic = (codigo: string, extra: Partial<Licitacion> = {}): Licitacion => ({
  CodigoExterno: codigo,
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

const RESULTADO: ResultadoAnalisis = {
  analisis: { resumen: 'Compra de papel', complejidad: 'baja' },
  modelo: 'claude-opus-5-5',
  generado: '2026-12-08T12:00:00+00:00',
  uso: { tokens_entrada: 100, tokens_salida: 50 },
};

function app(extra: Partial<OpcionesApp> = {}, cliente?: ClienteAgentes) {
  const fuente = crearFuenteMock();
  vi.spyOn(fuente, 'obtenerLicitacion').mockImplementation(async (c: string) => (c.startsWith('0000') ? null : lic(c)));
  const falso = cliente ?? { analizarLicitacion: vi.fn(async () => RESULTADO) };
  const analizador = new AnalizadorLicitaciones(falso, new CacheMemoria());
  return {
    cliente: falso,
    app: crearApp({ servicio: new ServicioMercadoPublico(fuente), modoMock: true, trustProxy: '1', analizador, ...extra }),
  };
}

describe('licitacionParaAnalisis', () => {
  it('envía solo campos públicos: sin responsables, correos, teléfonos ni RUT', () => {
    const datos = licitacionParaAnalisis(lic('1-1-L126'));
    const json = JSON.stringify(datos);
    for (const prohibido of ['Persona Funcionaria', '11.111.111-1', 'Otra Persona', 'persona@example.com', '1234 5678']) {
      expect(json).not.toContain(prohibido);
    }
    expect(datos).toMatchObject({ codigo: '1-1-L126', organismo: 'Municipalidad de Ejemplo', renovable: false });
    expect(datos.fechas).toEqual({ FechaCierre: '2026-12-20T15:00:00' });
    expect(datos.items[0]).toEqual({ producto: 'Papel', cantidad: 500, unidad: 'Resma' });
  });

  it('recorta textos y listas a los topes que acepta el servicio de agentes', () => {
    const muchos = Array.from({ length: 600 }, () => ({ NombreProducto: 'x', Descripcion: 'd'.repeat(5_000) }));
    const datos = licitacionParaAnalisis(
      lic('1-1-L126', { Descripcion: 'a'.repeat(30_000), Nombre: 'n'.repeat(900), Items: { Cantidad: 600, Listado: muchos } }),
    );
    expect(datos.descripcion).toHaveLength(20_000);
    expect(datos.nombre).toHaveLength(500);
    expect(datos.items.length).toBeLessThanOrEqual(100);
    expect(datos.items[0]!.descripcion).toHaveLength(500);
  });

  it('acota el costo: presupuesto total de caracteres, recortando primero los ítems (#24)', () => {
    const muchos = Array.from({ length: 100 }, () => ({ NombreProducto: 'p'.repeat(500), Descripcion: 'd'.repeat(500) }));
    const datos = licitacionParaAnalisis(lic('1-1-L126', { Descripcion: 'a'.repeat(30_000), Items: { Cantidad: 100, Listado: muchos } }));
    const total = (datos.descripcion?.length ?? 0) + datos.items.reduce((s, i) => s + (i.producto?.length ?? 0) + (i.descripcion?.length ?? 0), 0);
    expect(datos.descripcion).toHaveLength(20_000);
    expect(total).toBeLessThanOrEqual(60_000);
    expect(datos.items.length).toBeLessThan(100);
    // Cuerpo bien bajo el límite de 400 KB del servicio Python
    expect(Buffer.byteLength(JSON.stringify({ licitacion: datos }))).toBeLessThan(400_000);
  });

  it('no parte emojis al recortar (un surrogate suelto rompía el análisis de esa licitación) (#24)', () => {
    const datos = licitacionParaAnalisis(lic('1-1-L126', { Nombre: `${'n'.repeat(498)}😀😀😀` }));
    expect(datos.nombre).toBe(`${'n'.repeat(498)}😀…`);
    expect(JSON.stringify(datos)).not.toMatch(/\\ud8[0-9a-f]{2}(?!\\udc)/i);
    expect(() => new TextEncoder().encode(datos.nombre)).not.toThrow();
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(datos.nombre)).toBe(false);
  });

  it('enmascara correos, teléfonos y RUT en textos libres, antes de calcular la huella (#24)', () => {
    const texto =
      'Consultas a juan.perez@muni.cl o al +56 9 1234 5678, (2) 2345 6789, 56-2-2345-6789 o 9 8765 4321. Responsable RUT 12.345.678-9. Monto 15000000, 1.500.000 y 2.000 unidades.';
    const datos = licitacionParaAnalisis(
      lic('1-1-L126', { Descripcion: texto, Items: { Cantidad: 1, Listado: [{ NombreProducto: 'x', Descripcion: 'contacto 11.111.111-K' }] } }),
    );
    expect(datos.descripcion).toBe(
      'Consultas a [correo] o al [teléfono], [teléfono], [teléfono] o [teléfono]. Responsable RUT [rut]. Monto 15000000, 1.500.000 y 2.000 unidades.',
    );
    expect(datos.items[0]!.descripcion).toBe('contacto [rut]');
  });

  it('un monto de 9 dígitos que empieza con 9 no se confunde con un móvil', () => {
    const datos = licitacionParaAnalisis(lic('1-1-L126', { Descripcion: 'Presupuesto 950000000. Fono: 912345678, cel 987654321.' }));
    expect(datos.descripcion).toBe('Presupuesto 950000000. Fono: [teléfono], cel [teléfono].');
  });
});

describe('GET /licitaciones/:codigo/analisis', () => {
  it('404 si el análisis no está habilitado, y /salud lo informa', async () => {
    const a = crearApp({ servicio: new ServicioMercadoPublico(crearFuenteMock()), modoMock: true });
    expect((await request(a).get('/api/v1/salud')).body.analisis).toBe(false);
    expect((await request(a).get('/api/v1/licitaciones/1-1-L126/analisis')).status).toBe(404);
  });

  it('analiza y la segunda vez sale de caché sin llamar al servicio', async () => {
    const { app: a, cliente } = app();
    expect((await request(a).get('/api/v1/salud')).body.analisis).toBe(true);
    const r1 = await request(a).get('/api/v1/licitaciones/1-1-L126/analisis');
    expect(r1.status).toBe(200);
    expect(r1.body).toMatchObject({ analisis: { complejidad: 'baja' }, desdeCache: false });
    expect(r1.headers['x-analisis-cache']).toBe('MISS');
    const r2 = await request(a).get('/api/v1/licitaciones/1-1-L126/analisis');
    expect(r2.headers['x-analisis-cache']).toBe('HIT');
    expect(r2.body.desdeCache).toBe(true);
    expect(cliente.analizarLicitacion).toHaveBeenCalledTimes(1);
  });

  it('404 si la licitación no existe, sin llamar al modelo', async () => {
    const { app: a, cliente } = app();
    expect((await request(a).get('/api/v1/licitaciones/0000-1-L126/analisis')).status).toBe(404);
    expect(cliente.analizarLicitacion).not.toHaveBeenCalled();
  });

  it('el límite por IP solo cuenta los análisis que llamaron al modelo', async () => {
    const { app: a } = app({ limiteAnalisisPorHora: 2 });
    const codigos: number[] = [];
    for (const c of ['1-1-L126', '1-1-L126', '1-1-L126', '1-2-L126', '1-3-L126']) {
      codigos.push((await request(a).get(`/api/v1/licitaciones/${c}/analisis`)).status);
    }
    // Las repeticiones salen de caché y no cuentan; el tercer análisis nuevo se rechaza
    expect(codigos).toEqual([200, 200, 200, 200, 429]);
  });

  it('el presupuesto global frena aunque cada análisis venga de otra IP', async () => {
    const { app: a } = app({ limiteAnalisisPorHora: 100, limiteAnalisisGlobalPorHora: 2 });
    const codigos: number[] = [];
    for (let i = 1; i <= 3; i++) {
      codigos.push((await request(a).get(`/api/v1/licitaciones/1-${i}-L126/analisis`).set('X-Forwarded-For', `198.51.100.${i}`)).status);
    }
    expect(codigos).toEqual([200, 200, 429]);
  });

  it('tope diario global de gasto (#24)', async () => {
    const { app: a } = app({ limiteAnalisisPorHora: 100, limiteAnalisisGlobalPorHora: 100, limiteAnalisisGlobalPorDia: 2 });
    const codigos: number[] = [];
    for (let i = 1; i <= 3; i++) codigos.push((await request(a).get(`/api/v1/licitaciones/1-${i}-L126/analisis`)).status);
    expect(codigos).toEqual([200, 200, 429]);
  });

  it('los 429 de análisis no descuentan el presupuesto de consultas a Mercado Público (#24)', async () => {
    const { app: a } = app({ limiteAnalisisPorHora: 1, limiteConsultasNuevasPorHora: 3 });
    const codigos: number[] = [];
    // 1 análisis nuevo (gasta 1 consulta a MP) y luego varios 429 del límite de análisis
    for (let i = 1; i <= 5; i++) codigos.push((await request(a).get(`/api/v1/licitaciones/1-${i}-L126/analisis`)).status);
    expect(codigos).toEqual([200, 429, 429, 429, 429]);
    // Sin el arreglo, los 429 habrían agotado limiteCosto y esto también sería 429
    expect((await request(a).get('/api/v1/licitaciones/2-1-L126')).status).toBe(200);
    expect((await request(a).get('/api/v1/licitaciones/2-2-L126')).status).toBe(200);
  });

  it('traduce los errores del servicio de agentes', async () => {
    const cliente = { analizarLicitacion: vi.fn(async () => Promise.reject(new AgentesError(503, 'ocupado', 15))) };
    const { app: a } = app({}, cliente);
    const r = await request(a).get('/api/v1/licitaciones/1-1-L126/analisis');
    expect(r.status).toBe(503);
    expect(r.headers['retry-after']).toBe('15');
    expect(r.body).toEqual({ error: 'ocupado' });
  });

  it('valida el código antes de consultar', async () => {
    const { app: a, cliente } = app();
    expect((await request(a).get('/api/v1/licitaciones/%3Cscript%3E/analisis')).status).toBe(400);
    expect(cliente.analizarLicitacion).not.toHaveBeenCalled();
  });
});

describe('ClienteAgentesHttp', () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

  async function servidor(responder: (req: IncomingMessage, cuerpo: string) => { status: number; body?: unknown; headers?: Record<string, string> }) {
    const recibidas: { req: IncomingMessage; cuerpo: string }[] = [];
    server = createServer((req, res) => {
      let cuerpo = '';
      req.on('data', (c) => (cuerpo += c));
      req.on('end', () => {
        recibidas.push({ req, cuerpo });
        const r = responder(req, cuerpo);
        res.writeHead(r.status, { 'content-type': 'application/json', ...r.headers });
        res.end(JSON.stringify(r.body ?? { error: 'detalle interno que no debe filtrarse' }));
      });
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    const { port } = server!.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, recibidas };
  }

  it('envía el token y la licitación', async () => {
    const { url, recibidas } = await servidor(() => ({ status: 200, body: RESULTADO }));
    const r = await new ClienteAgentesHttp(url, 'k'.repeat(40)).analizarLicitacion(licitacionParaAnalisis(lic('1-1-L126')));
    expect(r.modelo).toBe('claude-opus-5-5');
    expect(recibidas[0]!.req.url).toBe('/v1/analisis/licitacion');
    expect(recibidas[0]!.req.headers.authorization).toBe(`Bearer ${'k'.repeat(40)}`);
    expect(JSON.parse(recibidas[0]!.cuerpo).licitacion.codigo).toBe('1-1-L126');
  });

  it.each([
    [422, 422],
    [503, 503],
    [504, 504],
    [401, 502],
    [500, 502],
  ])('respuesta %i → AgentesError %i sin filtrar el detalle interno', async (recibido, esperado) => {
    const { url } = await servidor(() => ({ status: recibido, headers: { 'retry-after': '20' } }));
    const err = await new ClienteAgentesHttp(url, 'k'.repeat(40)).analizarLicitacion(licitacionParaAnalisis(lic('1-1-L126'))).catch((e) => e);
    expect(err).toBeInstanceOf(AgentesError);
    expect(err.status).toBe(esperado);
    expect(err.message).not.toContain('detalle interno');
    if (recibido === 503) expect(err.reintentarSeg).toBe(20);
  });

  it('sin conexión → 503', async () => {
    const err = await new ClienteAgentesHttp('http://127.0.0.1:1', 'k'.repeat(40))
      .analizarLicitacion(licitacionParaAnalisis(lic('1-1-L126')))
      .catch((e) => e);
    expect(err).toBeInstanceOf(AgentesError);
    expect(err.status).toBe(503);
  });
});
