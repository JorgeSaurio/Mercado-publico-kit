/**
 * Cliente del servicio de agentes (Python/FastAPI, apps/agents).
 *
 * El servicio Python no tiene acceso al ticket de Mercado Público ni a la base de datos: esta API
 * le envía solo los campos públicos de la licitación que necesita (sin contactos ni datos de
 * personas), guarda el resultado en caché y aplica los límites de uso.
 */
import { createHash } from 'node:crypto';
import type { Licitacion } from '@mp/sdk';
import type { Cache, ResultadoCache } from './cache.js';

/** Lo que espera el servicio Python (apps/agents/agentes/modelos.py: LicitacionEntrada). */
export interface LicitacionParaAnalisis {
  codigo: string;
  nombre: string;
  descripcion?: string;
  estado?: string;
  tipo?: string;
  moneda?: string;
  monto_estimado?: number;
  organismo?: string;
  unidad?: string;
  region?: string;
  comuna?: string;
  fechas: Record<string, string>;
  duracion_contrato?: string;
  renovable?: boolean;
  subcontratacion?: string;
  tipo_pago?: string;
  fuente_financiamiento?: string;
  reclamos?: number;
  items: {
    categoria?: string;
    producto?: string;
    descripcion?: string;
    cantidad?: number;
    unidad?: string;
  }[];
}

export interface ResultadoAnalisis {
  analisis: Record<string, unknown>;
  modelo: string;
  generado: string;
  uso: { tokens_entrada: number; tokens_salida: number };
}

export interface ClienteAgentes {
  analizarLicitacion(datos: LicitacionParaAnalisis): Promise<ResultadoAnalisis>;
}

/** Error del servicio de agentes ya traducido a lo que se responde al cliente. */
export class AgentesError extends Error {
  constructor(
    readonly status: number,
    mensaje: string,
    readonly reintentarSeg?: number,
  ) {
    super(mensaje);
  }
}

// Mismos topes que valida el servicio Python: se recorta aquí para no rechazar licitaciones largas.
// También acotan el costo de cada análisis (tokens de entrada).
const MAX_TEXTO = 500;
const MAX_DESCRIPCION = 20_000;
const MAX_DESC_ITEM = 500;
const MAX_ITEMS = 100;
/** Presupuesto total de caracteres de texto libre (descripción + ítems). Se recortan primero los ítems. */
const MAX_CARACTERES = 60_000;

/**
 * Datos personales que suelen aparecer en textos libres ("consultas a nombre@municipio.cl, fono …").
 * Se enmascaran antes de enviarlos a un tercero (Ley 21.719): el análisis no los necesita.
 */
const CORREO = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
// Con guion obligatorio: sin él, cualquier monto de 8-9 dígitos parecería un RUT
const RUT = /\b\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]\b/g;
// Solo formatos de teléfono chilenos (no montos): con código de país (+56 9 1234 5678, 56-2-2345-6789),
// móvil sin código (9 1234 5678) o con código de área entre paréntesis ((2) 2345 6789)
const TELEFONO = [
  /\+?\b56[\s.-]?\(?\d{1,2}\)?[\s.-]?\d{3,4}[\s.-]?\d{4}\b/g,
  // Móvil sin código: con algún separador (9 1234 5678), o pegado solo si va tras fono/cel/tel…
  // (sin esa condición, un monto como 950000000 parecería un móvil)
  /\b9(?:[\s.-]\d{4}[\s.-]?\d{4}|\d{4}[\s.-]\d{4})\b/g,
  /(?<=\b(?:fono|cel(?:ular)?|tel(?:[eé]fono)?|whatsapp|m[oó]vil)\D{0,10})9\d{8}\b/gi,
  /\(\d{1,2}\)[\s.-]?\d{3,4}[\s.-]?\d{4}\b/g,
];

export function enmascararDatosPersonales(s: string): string {
  let r = s.replace(CORREO, '[correo]').replace(RUT, '[rut]');
  for (const re of TELEFONO) r = r.replace(re, '[teléfono]');
  return r;
}

/** Recorta por puntos de código (no parte emojis: un surrogate suelto rompe el JSON en UTF-8). */
const recortar = (s: string | null | undefined, max: number): string | undefined => {
  const t = s ? enmascararDatosPersonales(s).trim() : '';
  if (!t) return undefined;
  const cps = Array.from(t);
  return cps.length > max ? `${cps.slice(0, max - 1).join('')}…` : t;
};
const largo = (s?: string) => (s ? Array.from(s).length : 0);
const numero = (n: number | null | undefined): number | undefined => (typeof n === 'number' && Number.isFinite(n) ? n : undefined);

/** Lista blanca de campos públicos. Nada de responsables, correos, teléfonos ni RUT de personas. */
export function licitacionParaAnalisis(l: Licitacion): LicitacionParaAnalisis {
  const fechas: Record<string, string> = {};
  for (const [k, v] of Object.entries(l.Fechas ?? {})) {
    const t = recortar(typeof v === 'string' ? v : undefined, MAX_TEXTO);
    if (t) fechas[k.slice(0, 60)] = t;
  }
  const duracion = [l.TiempoDuracionContrato, l.TipoDuracionContrato].map((s) => s?.trim()).filter(Boolean).join(' ');
  const descripcion = recortar(l.Descripcion, MAX_DESCRIPCION);

  // Ítems hasta agotar el presupuesto de caracteres que deja la descripción
  let disponible = MAX_CARACTERES - largo(descripcion);
  const items: LicitacionParaAnalisis['items'] = [];
  for (const i of (l.Items?.Listado ?? []).slice(0, MAX_ITEMS)) {
    const item = {
      categoria: recortar(i.Categoria, MAX_TEXTO),
      producto: recortar(i.NombreProducto, MAX_TEXTO),
      descripcion: recortar(i.Descripcion, MAX_DESC_ITEM),
      cantidad: numero(i.Cantidad),
      unidad: recortar(i.UnidadMedida, MAX_TEXTO),
    };
    const costo = largo(item.categoria) + largo(item.producto) + largo(item.descripcion) + largo(item.unidad);
    if (costo > disponible) break;
    disponible -= costo;
    items.push(item);
  }

  return {
    codigo: l.CodigoExterno,
    nombre: recortar(l.Nombre, MAX_TEXTO) ?? l.CodigoExterno,
    descripcion,
    estado: recortar(l.Estado, MAX_TEXTO),
    tipo: recortar(l.Tipo, MAX_TEXTO),
    moneda: recortar(l.Moneda, MAX_TEXTO),
    monto_estimado: numero(l.MontoEstimado),
    organismo: recortar(l.Comprador?.NombreOrganismo, MAX_TEXTO),
    unidad: recortar(l.Comprador?.NombreUnidad, MAX_TEXTO),
    region: recortar(l.Comprador?.RegionUnidad, MAX_TEXTO),
    comuna: recortar(l.Comprador?.ComunaUnidad, MAX_TEXTO),
    fechas,
    duracion_contrato: recortar(duracion, MAX_TEXTO),
    renovable: l.EsRenovable === undefined || l.EsRenovable === null ? undefined : l.EsRenovable === 1,
    subcontratacion: recortar(l.SubContratacion, MAX_TEXTO),
    tipo_pago: recortar(l.TipoPago, MAX_TEXTO),
    fuente_financiamiento: recortar(l.FuenteFinanciamiento, MAX_TEXTO),
    reclamos: numero(l.CantidadReclamos),
    items,
  };
}

export class ClienteAgentesHttp implements ClienteAgentes {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly timeoutMs = 200_000,
  ) {}

  async analizarLicitacion(datos: LicitacionParaAnalisis): Promise<ResultadoAnalisis> {
    let res: Response;
    try {
      res = await fetch(new URL('/v1/analisis/licitacion', this.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
        body: JSON.stringify({ licitacion: datos }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (e) {
      const timeout = (e as Error).name === 'TimeoutError';
      console.error(`[agentes] ${timeout ? 'timeout' : 'sin conexión'}: ${(e as Error).message}`);
      throw new AgentesError(timeout ? 504 : 503, 'El servicio de análisis no está disponible. Intenta más tarde.', 30);
    }
    if (res.ok) return (await res.json()) as ResultadoAnalisis;

    // No se reenvía el texto del servicio interno: se traduce a mensajes propios
    await res.body?.cancel();
    console.error(`[agentes] respuesta ${res.status}`);
    if (res.status === 422) throw new AgentesError(422, 'No fue posible analizar esta licitación.');
    if (res.status === 503) {
      const seg = Number(res.headers.get('retry-after'));
      // 503 cubre ocupado, límite del modelo y clave mal configurada: mensaje genérico
      throw new AgentesError(503, 'El análisis no está disponible en este momento. Intenta en unos minutos.', Number.isFinite(seg) && seg > 0 ? seg : 30);
    }
    if (res.status === 504) throw new AgentesError(504, 'El análisis tardó demasiado. Intenta nuevamente.');
    // 401 (token mal configurado), 5xx y otros
    throw new AgentesError(502, 'El servicio de análisis no respondió correctamente.');
  }
}

/** Dura más que el detalle: si la licitación cambia, cambia la huella y se analiza de nuevo. */
const TTL_ANALISIS = 7 * 24 * 60 * 60_000;

export class AnalizadorLicitaciones {
  constructor(
    private readonly cliente: ClienteAgentes,
    private readonly cache: Cache,
  ) {}

  /**
   * Analiza la licitación. `alLlamar` se invoca solo cuando de verdad se llamará al modelo
   * (no hay análisis en caché), para que los límites de uso cuenten únicamente esas peticiones.
   */
  analizar(l: Licitacion, alLlamar?: () => void): Promise<ResultadoCache<ResultadoAnalisis>> {
    const datos = licitacionParaAnalisis(l);
    const huella = createHash('sha256').update(JSON.stringify(datos)).digest('hex').slice(0, 16);
    return this.cache.obtener(`ana:lic:${datos.codigo}:${huella}`, TTL_ANALISIS, () => {
      alLlamar?.();
      return this.cliente.analizarLicitacion(datos);
    });
  }
}
