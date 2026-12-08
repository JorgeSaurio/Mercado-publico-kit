import type { Empresa, Licitacion, OrdenCompra } from '@mp/sdk';

/**
 * Cliente del frontend. Habla SOLO con tu backend (nunca con api.mercadopublico.cl),
 * así el ticket queda protegido en el servidor.
 */
const BASE = `${(import.meta.env.VITE_API_URL ?? '').replace(/\/$/, '')}/api/v1`;

export class ErrorApi extends Error {
  constructor(readonly status: number, mensaje: string) {
    super(mensaje);
  }
}

async function get<T>(ruta: string, params?: Record<string, string | number | undefined>): Promise<T> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== '') qs.set(k, String(v));
  const url = `${BASE}${ruta}${qs.size ? `?${qs}` : ''}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' } });
  } catch {
    throw new ErrorApi(0, 'Sin conexión con el servidor. Revisa tu internet.');
  }
  const cuerpo = await res.json().catch(() => ({}));
  if (!res.ok) throw new ErrorApi(res.status, cuerpo.error ?? `Error ${res.status}`);
  return cuerpo as T;
}

export interface Pagina<T> {
  total: number;
  pagina: number;
  porPagina: number;
  items: T[];
  meta: { desdeCache: boolean; actualizado: string; fechaConsulta: string | null };
}

export type LicitacionResumen = Licitacion & { EstadoNombre: string };
export type OrdenCompraResumen = OrdenCompra & { EstadoNombre: string };

export interface ParamsBusqueda {
  fecha?: string;
  estado?: string;
  organismo?: string;
  proveedor?: string;
  q?: string;
  orden?: string;
  pagina?: number;
  porPagina?: number;
}

export interface EstadoServidor {
  modo: 'mock' | 'real';
  /** Público: solo el porcentaje de la cuota diaria usado (el detalle exige token de administración). */
  cuota: { porcentaje: number };
}

export interface Salud {
  ok: boolean;
  modo: 'mock' | 'real';
  /** El servidor tiene activado el análisis con IA. */
  analisis?: boolean;
}

/** Salida del servicio de agentes (apps/agents/agentes/modelos.py: AnalisisLicitacion). */
export interface AnalisisLicitacion {
  resumen: string;
  que_se_compra: string[];
  requisitos_y_condiciones: string[];
  fechas_clave: { hito: string; fecha: string }[];
  riesgos_y_alertas: string[];
  preguntas_para_el_comprador: string[];
  complejidad: 'baja' | 'media' | 'alta';
  perfil_proveedor: string;
}

export interface RespuestaAnalisis {
  analisis: AnalisisLicitacion;
  modelo: string;
  generado: string;
  desdeCache: boolean;
}

export const api = {
  salud: () => get<Salud>('/salud'),
  estado: () => get<EstadoServidor>('/estado'),
  analisisLicitacion: (codigo: string) => get<RespuestaAnalisis>(`/licitaciones/${encodeURIComponent(codigo)}/analisis`),
  licitaciones: (p: ParamsBusqueda) => get<Pagina<LicitacionResumen>>('/licitaciones', { ...p }),
  licitacion: (codigo: string) => get<Licitacion>(`/licitaciones/${encodeURIComponent(codigo)}`),
  ordenes: (p: ParamsBusqueda) => get<Pagina<OrdenCompraResumen>>('/ordenes-compra', { ...p }),
  orden: (codigo: string) => get<OrdenCompra>(`/ordenes-compra/${encodeURIComponent(codigo)}`),
  proveedor: (rut: string) => get<Empresa>(`/proveedores/${encodeURIComponent(rut)}`),
  compradores: (p: { q?: string; pagina?: number; porPagina?: number }) => get<Pagina<Empresa>>('/compradores', p),
};
