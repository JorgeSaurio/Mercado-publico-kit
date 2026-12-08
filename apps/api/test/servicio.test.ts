import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { CuotaAgotadaError, MercadoPublicoError, type Licitacion, type OrdenCompra } from '@mp/sdk';
import { crearApp } from '../src/app.js';
import type { Guardado, Repositorio } from '../src/db.js';
import { crearFuenteMock } from '../src/mock.js';
import { ServicioMercadoPublico } from '../src/servicio.js';

/** Repositorio en memoria con la misma interfaz que el de Postgres. */
function repoEnMemoria() {
  const lic = new Map<string, { resumen: Licitacion; detalle?: Guardado<Licitacion> }>();
  const oc = new Map<string, { resumen: OrdenCompra; detalle?: Guardado<OrdenCompra> }>();
  const compradores = new Map<string, string>();
  const repo: Repositorio = {
    guardarLicitaciones: async (items) => items.forEach((l) => lic.set(l.CodigoExterno, { ...lic.get(l.CodigoExterno), resumen: l })),
    guardarLicitacionDetalle: async (l) => void lic.set(l.CodigoExterno, { resumen: l, detalle: { valor: l, actualizado: new Date() } }),
    licitacionDetalle: async (c) => lic.get(c)?.detalle ?? null,
    guardarOrdenes: async (items) => items.forEach((o) => oc.set(o.Codigo, { ...oc.get(o.Codigo), resumen: o })),
    guardarOrdenDetalle: async (o) => void oc.set(o.Codigo, { resumen: o, detalle: { valor: o, actualizado: new Date() } }),
    ordenDetalle: async (c) => oc.get(c)?.detalle ?? null,
    guardarCompradores: async (items) => items.forEach((c) => compradores.set(c.CodigoEmpresa, c.NombreEmpresa)),
    purgarAntiguos: async () => 0,
    disponible: async () => true,
    cerrar: async () => undefined,
  };
  return { repo, lic, oc, compradores };
}

describe('histórico (Postgres) desde el servicio', () => {
  it('guarda las listas y los detalles consultados, ya minimizados', async () => {
    const fuente = crearFuenteMock();
    const { repo, lic, oc, compradores } = repoEnMemoria();
    const s = new ServicioMercadoPublico(fuente, { repo });

    const lista = await s.buscarLicitaciones({ estado: 'activas', pagina: 1, porPagina: 5 });
    await s.buscarOrdenes({ pagina: 1, porPagina: 5 });
    await s.compradores(undefined, 1, 5);
    const codigo = lista.items[0]!.CodigoExterno;
    await s.licitacion(codigo);
    await s.esperarEscrituras();

    expect(lic.size).toBe(lista.total);
    expect(oc.size).toBeGreaterThan(0);
    expect(compradores.size).toBeGreaterThan(0);
    const guardada = lic.get(codigo)!.detalle!.valor;
    expect(guardada.Comprador).toBeDefined();
    expect(guardada.Comprador).not.toHaveProperty('NombreUsuario');
    expect(guardada).not.toHaveProperty('EmailResponsablePago');
  });

  it('el histórico no guarda RUT ni dirección de proveedores', async () => {
    const fuente = crearFuenteMock();
    const { repo, lic, oc } = repoEnMemoria();
    const s = new ServicioMercadoPublico(fuente, { repo });
    vi.spyOn(fuente, 'obtenerLicitacion').mockResolvedValueOnce({
      CodigoExterno: 'A-1-LE26',
      Nombre: 'X',
      CodigoEstado: 8,
      Items: { Cantidad: 1, Listado: [{ Adjudicacion: { RutProveedor: '11.111.111-1', NombreProveedor: 'Juan Pérez' } }] },
    });
    vi.spyOn(fuente, 'obtenerOrdenCompra').mockResolvedValueOnce({
      Codigo: 'B-1-SE26',
      Nombre: 'Y',
      CodigoEstado: 6,
      Proveedor: { Codigo: '99', Nombre: 'Juan Pérez', RutSucursal: '11.111.111-1', Direccion: 'Calle 1' },
    });
    const vivo = await s.licitacion('A-1-LE26');
    await s.ordenCompra('B-1-SE26');
    await s.esperarEscrituras();

    // la respuesta en vivo mantiene el registro público
    expect(vivo.valor?.Items?.Listado[0]?.Adjudicacion?.RutProveedor).toBe('11.111.111-1');
    const adj = lic.get('A-1-LE26')!.detalle!.valor.Items!.Listado[0]!.Adjudicacion!;
    expect(adj).toEqual({ NombreProveedor: 'Juan Pérez' });
    expect(oc.get('B-1-SE26')!.detalle!.valor.Proveedor).toEqual({ Codigo: '99', Nombre: 'Juan Pérez' });
  });

  it('las búsquedas por RUT no van a la caché compartida', async () => {
    const fuente = crearFuenteMock();
    const s = new ServicioMercadoPublico(fuente);
    const espia = vi.spyOn(s.cache, 'obtener');
    await s.proveedor('76.000.000-0').catch(() => undefined);
    expect(espia).not.toHaveBeenCalled();
  });

  it('un error de la base no afecta la respuesta', async () => {
    const { repo } = repoEnMemoria();
    repo.guardarLicitaciones = async () => {
      throw new Error('db caída');
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = new ServicioMercadoPublico(crearFuenteMock(), { repo });
    const r = await s.buscarLicitaciones({ estado: 'activas', pagina: 1, porPagina: 5 });
    await s.esperarEscrituras();
    expect(r.items.length).toBe(5);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('sirve el detalle guardado si se agota la cuota o falla Mercado Público', async () => {
    const fuente = crearFuenteMock();
    const { repo } = repoEnMemoria();
    const s = new ServicioMercadoPublico(fuente, { repo });
    const { items } = await s.buscarLicitaciones({ estado: 'activas', pagina: 1, porPagina: 2 });
    const [a, b] = items.map((l) => l.CodigoExterno) as [string, string];
    await s.licitacion(a);
    await s.licitacion(b);
    await s.esperarEscrituras();
    await s.cache.limpiar();

    const espia = vi.spyOn(fuente, 'obtenerLicitacion');
    espia.mockRejectedValueOnce(new CuotaAgotadaError(10));
    const r1 = await s.licitacion(a);
    expect(r1.valor?.CodigoExterno).toBe(a);
    expect(r1.desdeCache).toBe(true);

    espia.mockRejectedValueOnce(new MercadoPublicoError('caída', { status: 503 }));
    expect((await s.licitacion(b)).valor?.CodigoExterno).toBe(b);
  });

  it('no oculta errores del cliente ni inventa datos sin respaldo', async () => {
    const fuente = crearFuenteMock();
    const { repo } = repoEnMemoria();
    const s = new ServicioMercadoPublico(fuente, { repo });
    const espia = vi.spyOn(fuente, 'obtenerOrdenCompra');
    espia.mockRejectedValueOnce(new CuotaAgotadaError(10));
    await expect(s.ordenCompra('1-1-SE99')).rejects.toBeInstanceOf(CuotaAgotadaError);
    espia.mockRejectedValueOnce(new MercadoPublicoError('mal', { status: 400 }));
    await expect(s.ordenCompra('1-1-SE99')).rejects.toBeInstanceOf(MercadoPublicoError);
  });

  it('/estado con token informa el estado de la base', async () => {
    const { repo } = repoEnMemoria();
    const token = 'x'.repeat(32);
    const app = crearApp({ servicio: new ServicioMercadoPublico(crearFuenteMock(), { repo }), modoMock: true, tokenAdmin: token });
    const r = await request(app).get('/api/v1/estado').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    expect(r.body.db).toEqual({ disponible: true });
    expect(r.body.cache.tipo).toBe('memoria');
  });
});
