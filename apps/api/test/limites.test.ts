import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { CuotaAgotadaError, MercadoPublicoError, ServicioNoDisponibleError, hoyEnChile } from '@mp/sdk';
import { crearApp, type OpcionesApp } from '../src/app.js';
import { crearFuenteMock } from '../src/mock.js';
import { ServicioMercadoPublico } from '../src/servicio.js';

function app(extra: Partial<OpcionesApp> = {}) {
  const fuente = crearFuenteMock();
  return { fuente, app: crearApp({ servicio: new ServicioMercadoPublico(fuente), modoMock: true, trustProxy: '1', ...extra }) };
}

describe('límite de consultas nuevas (#6)', () => {
  it('rotar IPv6 dentro de un mismo /56 no evade el límite por cliente', async () => {
    const { app: a } = app({ limiteConsultasNuevasPorHora: 2 });
    const codigos: number[] = [];
    for (let i = 1; i <= 6; i++) {
      const r = await request(a).get(`/api/v1/licitaciones/9999-${i}-L126`).set('X-Forwarded-For', `2001:db8:1:${i}::${i}`);
      codigos.push(r.status);
    }
    expect(codigos).toEqual([404, 404, 429, 429, 429, 429]);
  });

  it('IPv6 de redes distintas sí son clientes distintos', async () => {
    const { app: a } = app({ limiteConsultasNuevasPorHora: 1 });
    const r1 = await request(a).get('/api/v1/licitaciones/9999-1-L126').set('X-Forwarded-For', '2001:db8:1::1');
    const r2 = await request(a).get('/api/v1/licitaciones/9999-2-L126').set('X-Forwarded-For', '2001:db9:1::1');
    expect([r1.status, r2.status]).toEqual([404, 404]);
  });

  it('el presupuesto global frena aunque la carga venga de muchas IP', async () => {
    const { app: a } = app({ limiteConsultasNuevasPorHora: 100, limiteConsultasNuevasGlobalPorHora: 3 });
    const codigos: number[] = [];
    for (let i = 1; i <= 5; i++) {
      const r = await request(a).get(`/api/v1/licitaciones/9999-${i}-L126`).set('X-Forwarded-For', `198.51.100.${i}`);
      codigos.push(r.status);
    }
    expect(codigos).toEqual([404, 404, 404, 429, 429]);
  });

  it('el presupuesto global no publica su cupo en las cabeceras', async () => {
    const { app: a } = app({ limiteConsultasNuevasPorHora: 7, limiteConsultasNuevasGlobalPorHora: 999 });
    const r = await request(a).get('/api/v1/licitaciones?estado=activas');
    expect(r.headers['ratelimit'] ?? '').not.toContain('999');
  });
});

describe('errores sin costo no descuentan presupuesto (#23)', () => {
  it('circuito abierto / cola llena / cuota agotada no agotan los límites de costo', async () => {
    const { app: a, fuente } = app({ limiteConsultasNuevasPorHora: 2, limiteConsultasNuevasGlobalPorHora: 2 });
    const espia = vi.spyOn(fuente, 'obtenerLicitacion');
    espia.mockRejectedValue(new ServicioNoDisponibleError('Mercado Público no está respondiendo.'));
    const codigos: number[] = [];
    for (let i = 1; i <= 4; i++) codigos.push((await request(a).get(`/api/v1/licitaciones/9999-${i}-L126`)).status);
    espia.mockRejectedValue(new CuotaAgotadaError(10));
    for (let i = 5; i <= 6; i++) codigos.push((await request(a).get(`/api/v1/licitaciones/9999-${i}-L126`)).status);
    expect(codigos).toEqual([503, 503, 503, 503, 429, 429]);

    // Mercado Público vuelve: el presupuesto sigue intacto (sin el arreglo, aquí ya habría 429)
    espia.mockRestore();
    const tras = [
      (await request(a).get('/api/v1/licitaciones/9999-7-L126')).status,
      (await request(a).get('/api/v1/licitaciones/9999-8-L126')).status,
      (await request(a).get('/api/v1/licitaciones/9999-9-L126')).status,
    ];
    expect(tras).toEqual([404, 404, 429]);
  });

  it('el 503 sin costo informa Retry-After y el mensaje del SDK', async () => {
    const { app: a, fuente } = app();
    vi.spyOn(fuente, 'obtenerOrdenCompra').mockRejectedValue(new ServicioNoDisponibleError('Hay demasiadas consultas en espera.'));
    const r = await request(a).get('/api/v1/ordenes-compra/1-1-SE26');
    expect(r.status).toBe(503);
    expect(r.headers['retry-after']).toBe('30');
    expect(r.body.error).toMatch(/en espera/);
  });

  it('una falla real de Mercado Público (sí llamó a la API) sigue contando', async () => {
    const { app: a, fuente } = app({ limiteConsultasNuevasPorHora: 2 });
    vi.spyOn(fuente, 'obtenerLicitacion').mockRejectedValue(new MercadoPublicoError('error interno', { status: 500 }));
    const codigos: number[] = [];
    for (let i = 1; i <= 3; i++) codigos.push((await request(a).get(`/api/v1/licitaciones/9999-${i}-L126`)).status);
    expect(codigos).toEqual([502, 502, 429]);
  });

  it('los 404 se cachean poco tiempo en navegadores y CDN', async () => {
    const { app: a } = app();
    const r = await request(a).get('/api/v1/licitaciones/9999-1-L126');
    expect(r.status).toBe(404);
    expect(r.headers['cache-control']).toContain('max-age=60,');
  });
});

describe('casos borde (#11)', () => {
  it('rechaza fechas anteriores al inicio de los datos sin gastar cuota', async () => {
    const { app: a, fuente } = app();
    const espia = vi.spyOn(fuente, 'listarLicitaciones');
    expect((await request(a).get('/api/v1/licitaciones?fecha=1000-01-01')).status).toBe(400);
    expect((await request(a).get('/api/v1/ordenes-compra?fecha=2006-12-31')).status).toBe(400);
    expect(espia).not.toHaveBeenCalled();
    expect((await request(a).get('/api/v1/licitaciones?fecha=2007-01-01')).status).toBe(200);
  });

  it('un 404 servido desde caché no cuenta como consulta nueva', async () => {
    const { app: a } = app({ limiteConsultasNuevasPorHora: 2 });
    const codigos: number[] = [];
    for (let i = 0; i < 4; i++) codigos.push((await request(a).get('/api/v1/licitaciones/9999-1-L126')).status);
    expect(codigos).toEqual([404, 404, 404, 404]);
  });

  it('sin fecha y con fecha=hoy comparten la misma consulta', async () => {
    const { app: a, fuente } = app();
    const espia = vi.spyOn(fuente, 'listarOrdenesCompra');
    await request(a).get('/api/v1/ordenes-compra');
    const r = await request(a).get(`/api/v1/ordenes-compra?fecha=${hoyEnChile()}`);
    expect(r.headers['x-cache']).toBe('HIT');
    expect(espia).toHaveBeenCalledTimes(1);
  });

  it('la búsqueda ignora términos repetidos y más allá del tope', async () => {
    const { app: a } = app();
    const muchos = Array.from({ length: 30 }, (_, i) => `t${i}`).join(' ');
    // los 8 primeros no existen: sin resultados, pero responde rápido y sin error
    const r = await request(a).get(`/api/v1/licitaciones?estado=todos&q=${encodeURIComponent(muchos)}`);
    expect(r.status).toBe(200);
    expect(r.body.total).toBe(0);
    const r2 = await request(a).get('/api/v1/licitaciones?estado=todos&q=adquisicion%20adquisicion%20insumos');
    expect(r2.body.total).toBeGreaterThan(0);
  });
});
