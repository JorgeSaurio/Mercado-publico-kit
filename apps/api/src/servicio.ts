import {
  CODIGOS_ESTADO_LICITACION,
  CODIGOS_ESTADO_OC,
  CuotaAgotadaError,
  MercadoPublicoError,
  formatearFechaMP,
  hoyEnChile,
  limpiarRut,
  type EstadoLicitacion,
  type EstadoOrdenCompra,
  type Licitacion,
  type OrdenCompra,
} from '@mp/sdk';
import { CacheMemoria, type Cache, type ResultadoCache } from './cache.js';
import type { Guardado, Repositorio } from './db.js';
import type { FuenteDatos } from './fuente.js';

const MIN = 60_000;
const HORA = 60 * MIN;

/** Política de caché: lo histórico no cambia, lo de hoy sí. */
export const TTL = {
  detalle: 15 * MIN,
  listaHoy: 10 * MIN,
  listaHistorica: 12 * HORA,
  activas: 10 * MIN,
  compradores: 24 * HORA,
  proveedor: 24 * HORA,
};

export interface Pagina<T> {
  total: number;
  pagina: number;
  porPagina: number;
  items: T[];
  meta: { desdeCache: boolean; actualizado: string; fechaConsulta: string | null };
}

export interface FiltrosBusqueda<E extends string> {
  fecha?: string; // YYYY-MM-DD
  estado?: E;
  organismo?: string;
  proveedor?: string;
  q?: string;
  pagina: number;
  porPagina: number;
  orden?: 'cierre_asc' | 'cierre_desc' | 'nombre';
}

/** Normaliza texto para búsquedas sin tildes ni mayúsculas. */
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function paginar<T>(items: T[], pagina: number, porPagina: number) {
  const inicio = (pagina - 1) * porPagina;
  return items.slice(inicio, inicio + porPagina);
}

export type LicitacionResumen = Licitacion & { EstadoNombre: string };
export type OrdenCompraResumen = OrdenCompra & { EstadoNombre: string };

export interface OpcionesServicio {
  /** Caché de respuestas (memoria por defecto; Redis para varias instancias). */
  cache?: Cache;
  /** Histórico en Postgres (opcional): se guarda lo consultado y sirve de respaldo del detalle. */
  repo?: Repositorio;
}

/** Errores en los que conviene servir el histórico guardado: cuota agotada o falla de Mercado Público. */
function esFallaDeFuente(e: unknown) {
  if (e instanceof CuotaAgotadaError) return true;
  return e instanceof MercadoPublicoError && (e.status === undefined || e.status >= 500 || e.reintentable === true);
}

export class ServicioMercadoPublico {
  readonly cache: Cache;
  /** Las búsquedas por RUT (posible persona natural) nunca salen de la memoria de este proceso. */
  private readonly cacheLocal = new CacheMemoria(1_000, 5_000_000);
  private readonly repo?: Repositorio;
  private escriturasPendientes = new Set<Promise<void>>();

  constructor(private readonly fuente: FuenteDatos, opciones: OpcionesServicio = {}) {
    this.cache = opciones.cache ?? new CacheMemoria();
    this.repo = opciones.repo;
  }

  /** Guarda en Postgres sin demorar la respuesta; un error de la base no afecta al usuario. */
  private persistir(escribir: (r: Repositorio) => Promise<void>) {
    if (!this.repo) return;
    const p = escribir(this.repo)
      .catch((e) => console.error(`[db] no se pudo guardar: ${(e as Error)?.message ?? e}`))
      .finally(() => this.escriturasPendientes.delete(p));
    this.escriturasPendientes.add(p);
  }

  /** Espera las escrituras en curso (para apagar el proceso sin perder datos, y para tests). */
  async esperarEscrituras() {
    await Promise.all([...this.escriturasPendientes]);
  }

  /** Si la fuente falló, intenta servir la copia guardada en Postgres; si no hay, relanza el error. */
  private async conRespaldo<T>(
    consulta: () => Promise<ResultadoCache<T | null>>,
    respaldo: (r: Repositorio) => Promise<Guardado<T> | null>,
  ): Promise<ResultadoCache<T | null>> {
    try {
      return await consulta();
    } catch (e) {
      if (!this.repo || !esFallaDeFuente(e)) throw e;
      const g = await respaldo(this.repo).catch(() => null);
      if (!g) throw e;
      return { valor: g.valor, desdeCache: true, actualizado: g.actualizado };
    }
  }

  private ttlLista(fecha?: string) {
    return !fecha || fecha >= hoyEnChile() ? TTL.listaHoy : TTL.listaHistorica;
  }

  // ─── Licitaciones ────────────────────────────────────────────────

  async buscarLicitaciones(f: FiltrosBusqueda<EstadoLicitacion>): Promise<Pagina<LicitacionResumen>> {
    const soloActivas = f.estado === 'activas' && !f.fecha && !f.organismo && !f.proveedor;
    const clave = soloActivas
      ? 'lic:activas'
      : `lic:${f.fecha ?? 'hoy'}:${f.estado ?? ''}:${f.organismo ?? ''}:${f.proveedor ?? ''}`;
    const ttl = soloActivas ? TTL.activas : this.ttlLista(f.fecha);

    const { valor, desdeCache, actualizado } = await this.cache.obtener(clave, ttl, async () => {
      const r = soloActivas
        ? await this.fuente.licitacionesActivas()
        : await this.fuente.listarLicitaciones({
            fecha: f.fecha,
            estado: f.estado,
            codigoOrganismo: f.organismo,
            codigoProveedor: f.proveedor,
          });
      this.persistir((repo) => repo.guardarLicitaciones(r.Listado ?? []));
      return r;
    });

    let items: LicitacionResumen[] = (valor.Listado ?? []).map((l) => ({
      ...l,
      EstadoNombre: CODIGOS_ESTADO_LICITACION[l.CodigoEstado] ?? `Estado ${l.CodigoEstado}`,
    }));

    if (f.q) {
      const terminos = norm(f.q).split(/\s+/).filter(Boolean);
      items = items.filter((l) => {
        const texto = norm(`${l.CodigoExterno} ${l.Nombre}`);
        return terminos.every((t) => texto.includes(t));
      });
    }

    const orden = f.orden ?? 'cierre_asc';
    items.sort((a, b) => {
      if (orden === 'nombre') return a.Nombre.localeCompare(b.Nombre, 'es');
      const ca = a.FechaCierre ?? '9999';
      const cb = b.FechaCierre ?? '9999';
      return orden === 'cierre_asc' ? ca.localeCompare(cb) : cb.localeCompare(ca);
    });

    return {
      total: items.length,
      pagina: f.pagina,
      porPagina: f.porPagina,
      items: paginar(items, f.pagina, f.porPagina),
      meta: { desdeCache, actualizado: actualizado.toISOString(), fechaConsulta: f.fecha ?? null },
    };
  }

  async licitacion(codigo: string) {
    return this.conRespaldo(
      () =>
        this.cache.obtener(`lic:det:${codigo}`, TTL.detalle, async () => {
          const l = minimizarLicitacion(await this.fuente.obtenerLicitacion(codigo));
          if (l) this.persistir((repo) => repo.guardarLicitacionDetalle(licitacionParaHistorico(l)));
          return l;
        }),
      (repo) => repo.licitacionDetalle(codigo),
    );
  }

  // ─── Órdenes de compra ───────────────────────────────────────────

  async buscarOrdenes(f: FiltrosBusqueda<EstadoOrdenCompra>): Promise<Pagina<OrdenCompraResumen>> {
    const clave = `oc:${f.fecha ?? 'hoy'}:${f.estado ?? ''}:${f.organismo ?? ''}:${f.proveedor ?? ''}`;
    const { valor, desdeCache, actualizado } = await this.cache.obtener(clave, this.ttlLista(f.fecha), async () => {
      const r = await this.fuente.listarOrdenesCompra({
        fecha: f.fecha,
        estado: f.estado,
        codigoOrganismo: f.organismo,
        codigoProveedor: f.proveedor,
      });
      this.persistir((repo) => repo.guardarOrdenes(r.Listado ?? []));
      return r;
    });

    let items: OrdenCompraResumen[] = (valor.Listado ?? []).map((o) => ({
      ...o,
      EstadoNombre: CODIGOS_ESTADO_OC[o.CodigoEstado] ?? `Estado ${o.CodigoEstado}`,
    }));
    if (f.q) {
      const terminos = norm(f.q).split(/\s+/).filter(Boolean);
      items = items.filter((o) => terminos.every((t) => norm(`${o.Codigo} ${o.Nombre}`).includes(t)));
    }
    if (f.orden === 'nombre') items.sort((a, b) => a.Nombre.localeCompare(b.Nombre, 'es'));

    return {
      total: items.length,
      pagina: f.pagina,
      porPagina: f.porPagina,
      items: paginar(items, f.pagina, f.porPagina),
      meta: { desdeCache, actualizado: actualizado.toISOString(), fechaConsulta: f.fecha ?? null },
    };
  }

  async ordenCompra(codigo: string) {
    return this.conRespaldo(
      () =>
        this.cache.obtener(`oc:det:${codigo}`, TTL.detalle, async () => {
          const o = minimizarOrden(await this.fuente.obtenerOrdenCompra(codigo));
          if (o) this.persistir((repo) => repo.guardarOrdenDetalle(ordenParaHistorico(o)));
          return o;
        }),
      (repo) => repo.ordenDetalle(codigo),
    );
  }

  // ─── Empresas ────────────────────────────────────────────────────

  async proveedor(rut: string) {
    return this.cacheLocal.obtener(`prov:${limpiarRut(rut)}`, TTL.proveedor, () => this.fuente.buscarProveedor(rut));
  }

  async compradores(q: string | undefined, pagina: number, porPagina: number) {
    const { valor, desdeCache, actualizado } = await this.cache.obtener('compradores', TTL.compradores, async () => {
      const r = await this.fuente.buscarCompradores();
      this.persistir((repo) => repo.guardarCompradores(r));
      return r;
    });
    let items = valor;
    if (q) {
      const terminos = norm(q).split(/\s+/).filter(Boolean);
      items = items.filter((c) => terminos.every((t) => norm(`${c.CodigoEmpresa} ${c.NombreEmpresa}`).includes(t)));
    }
    items = [...items].sort((a, b) => a.NombreEmpresa.localeCompare(b.NombreEmpresa, 'es'));
    return {
      total: items.length,
      pagina,
      porPagina,
      items: paginar(items, pagina, porPagina),
      meta: { desdeCache, actualizado: actualizado.toISOString(), fechaConsulta: null },
    };
  }

  async estado() {
    const [cuota, cache, db] = await Promise.all([
      this.fuente.sincronizarCuota ? this.fuente.sincronizarCuota() : this.fuente.estadoCuota(),
      this.cache.estadisticas(),
      this.repo ? this.repo.disponible() : undefined,
    ]);
    return { cuota, cache, ...(db === undefined ? {} : { db: { disponible: db } }) };
  }
}

// ─── Minimización de datos personales (Ley 21.719, principio de proporcionalidad) ─────
//
// La API oficial entrega datos de contacto de funcionarios y de personas de contacto de
// proveedores (nombre, RUT, cargo, correo, teléfono). La app no los usa y, además, durante
// un proceso de compra la comunicación con el organismo debe hacerse por la plataforma
// (foro de preguntas), no por contacto directo. Se eliminan antes de cachear y responder.

const CAMPOS_PERSONALES_COMPRADOR = [
  'RutUsuario', 'CodigoUsuario', 'NombreUsuario', 'CargoUsuario',
  'NombreContacto', 'CargoContacto', 'FonoContacto', 'MailContacto',
] as const;
const CAMPOS_PERSONALES_LICITACION = [
  'NombreResponsablePago', 'EmailResponsablePago',
  'NombreResponsableContrato', 'EmailResponsableContrato', 'FonoResponsableContrato',
] as const;
const CAMPOS_PERSONALES_PROVEEDOR = ['NombreContacto', 'CargoContacto', 'FonoContacto', 'MailContacto'] as const;

function sinCampos<T extends object>(obj: T | undefined, campos: readonly string[]): T | undefined {
  if (!obj) return obj;
  const copia = { ...obj } as Record<string, unknown>;
  for (const c of campos) delete copia[c];
  return copia as T;
}

export function minimizarLicitacion(l: Licitacion | null): Licitacion | null {
  if (!l) return l;
  const r = sinCampos(l, CAMPOS_PERSONALES_LICITACION)!;
  return { ...r, Comprador: sinCampos(l.Comprador, CAMPOS_PERSONALES_COMPRADOR) };
}

export function minimizarOrden(o: OrdenCompra | null): OrdenCompra | null {
  if (!o) return o;
  return {
    ...o,
    Comprador: sinCampos(o.Comprador, CAMPOS_PERSONALES_COMPRADOR),
    Proveedor: sinCampos(o.Proveedor, CAMPOS_PERSONALES_PROVEEDOR),
  };
}

// ─── Copia para el histórico (Postgres) ─────────────────────────────
//
// La respuesta en vivo muestra el registro público tal como lo publica ChileCompra (ya sin
// contactos). La copia que se conserva por más tiempo va además sin RUT ni dirección de
// proveedores, que pueden ser personas naturales: para analizar basta el código de proveedor
// de Mercado Público y su nombre.

export function licitacionParaHistorico(l: Licitacion): Licitacion {
  if (!l.Items?.Listado) return l;
  return {
    ...l,
    Items: {
      ...l.Items,
      Listado: l.Items.Listado.map((it) =>
        it.Adjudicacion ? { ...it, Adjudicacion: sinCampos(it.Adjudicacion, ['RutProveedor']) ?? null } : it,
      ),
    },
  };
}

export function ordenParaHistorico(o: OrdenCompra): OrdenCompra {
  return { ...o, Proveedor: sinCampos(o.Proveedor, ['RutSucursal', 'Direccion']) };
}

/** Valida que una fecha YYYY-MM-DD exista (reutiliza la validación del SDK). */
export function fechaValida(fecha: string) {
  try {
    formatearFechaMP(fecha);
    return true;
  } catch {
    return false;
  }
}
