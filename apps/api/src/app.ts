import compression from 'compression';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { rateLimit, type Options as OpcionesRateLimit, type Store } from 'express-rate-limit';
import helmet from 'helmet';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  CuotaAgotadaError,
  ESTADOS_LICITACION,
  ESTADOS_OC,
  MercadoPublicoError,
  ServicioNoDisponibleError,
  hoyEnChile,
  validarRut,
} from '@mp/sdk';
import { AgentesError, type AnalizadorLicitaciones } from './agentes.js';
import { openapi } from './openapi.js';
import { ServicioMercadoPublico, fechaValida } from './servicio.js';

export interface OpcionesApp {
  servicio: ServicioMercadoPublico;
  corsOrigins?: string[];
  rateLimitPorMinuto?: number;
  /** Consultas que NO salen de caché permitidas por IP y hora (protege la cuota diaria del ticket). */
  limiteConsultasNuevasPorHora?: number;
  /** Consultas que NO salen de caché permitidas por hora sumando a TODOS los clientes. */
  limiteConsultasNuevasGlobalPorHora?: number;
  webDist?: string;
  trustProxy?: string;
  modoMock?: boolean;
  /** Token para ver el detalle de /estado (cuota exacta y caché). Sin token solo se publica el porcentaje. */
  tokenAdmin?: string;
  /**
   * Crea el almacén de cada rate limit (p. ej. Redis) para que los límites se compartan entre
   * instancias. Sin él, cada proceso cuenta en memoria. `prefijo` distingue cada limitador.
   */
  crearStoreRateLimit?: (prefijo: string) => Store;
  /** Análisis con IA (servicio de agentes). Sin él, la ruta /licitaciones/:codigo/analisis responde 404. */
  analizador?: AnalizadorLicitaciones;
  /** Análisis nuevos (que llaman al modelo) por IP y hora. */
  limiteAnalisisPorHora?: number;
  /** Análisis nuevos por hora sumando a todos los clientes: acota el gasto en la API del modelo. */
  limiteAnalisisGlobalPorHora?: number;
  /** Análisis nuevos por día sumando a todos los clientes: tope de gasto diario. */
  limiteAnalisisGlobalPorDia?: number;
}

/** Inicio de los datos disponibles en la API de Mercado Público. */
const FECHA_MINIMA = '2007-01-01';

// ─── Esquemas de validación ───────────────────────────────────────

const fecha = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Usa el formato YYYY-MM-DD')
  .refine(fechaValida, 'Fecha inexistente')
  // Antes no hay datos en la API: consultar gastaría cuota en una lista vacía garantizada
  .refine((f) => f >= FECHA_MINIMA, `La fecha no puede ser anterior a ${FECHA_MINIMA}`)
  .refine((f) => f <= hoyEnChile(), 'La fecha no puede ser futura')
  .optional();
const codigoNum = z.string().regex(/^\d{1,10}$/, 'Debe ser un código numérico').optional();
const paginacion = {
  pagina: z.coerce.number().int().min(1).default(1),
  porPagina: z.coerce.number().int().min(1).max(200).default(25),
  q: z.string().trim().max(120).optional(),
};

const QueryLicitaciones = z.object({
  fecha,
  estado: z.enum(ESTADOS_LICITACION).optional(),
  organismo: codigoNum,
  proveedor: codigoNum,
  orden: z.enum(['cierre_asc', 'cierre_desc', 'nombre']).optional(),
  ...paginacion,
});

const QueryOrdenes = z.object({
  fecha,
  estado: z.enum(ESTADOS_OC).optional(),
  organismo: codigoNum,
  proveedor: codigoNum,
  orden: z.enum(['nombre']).optional(),
  ...paginacion,
});

const QueryCompradores = z.object(paginacion);

// Códigos tipo '1509-5-L114', '2097-241-SE14', '1057480-12-LE25'
const CodigoParam = z.string().regex(/^[A-Za-z0-9-]{3,40}$/, 'Código con formato inválido');
// RUT con o sin puntos y guion ('76.123.456-7', '761234567'). Se valida el formato ANTES del dígito
// verificador: limpiarRut descarta cualquier carácter extraño y dejaría pasar '<script>76123456-7'.
const RutParam = /^\d{1,2}\.?\d{3}\.?\d{3}-?[\dkK]$/;

class ErrorHttp extends Error {
  constructor(readonly status: number, mensaje: string, readonly detalles?: unknown) {
    super(mensaje);
  }
}

const sha256 = (s: string) => createHash('sha256').update(s).digest();

/**
 * Compara el Bearer recibido con el token sin filtrar información por tiempo de respuesta.
 * Se comparan los hashes (siempre 32 bytes) para no revelar tampoco el largo del token.
 */
function esAdmin(req: Request, token?: string): boolean {
  if (!token) return false;
  const m = /^Bearer ([!-~]{1,512})$/i.exec(req.get('authorization') ?? '');
  if (!m) return false;
  return timingSafeEqual(sha256(m[1]!), sha256(token));
}

function parsear<S extends z.ZodTypeAny>(esquema: S, datos: unknown): z.output<S> {
  const r = esquema.safeParse(datos);
  if (!r.success) {
    throw new ErrorHttp(400, 'Parámetros inválidos', r.error.issues.map((i) => ({ campo: i.path.join('.'), mensaje: i.message })));
  }
  return r.data;
}

/** Cabeceras de caché HTTP para que el navegador/CDN también ayuden a ahorrar cuota. */
function cacheHttp(res: Response, segundos: number, desdeCache: boolean, actualizado: Date | string) {
  res.set('Cache-Control', `public, max-age=${segundos}, stale-while-revalidate=${segundos * 2}`);
  res.set('X-Cache', desdeCache ? 'HIT' : 'MISS');
  res.set('X-Datos-Actualizados', new Date(actualizado).toISOString());
}

export function crearApp(o: OpcionesApp) {
  const { servicio } = o;
  const app = express();

  /** Rate limit con almacén compartido si existe (el store se encarga de no quedar abierto si Redis cae). */
  const limitador = (prefijo: string, opciones: Partial<OpcionesRateLimit>) =>
    rateLimit({
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      // IPv6: un cliente controla al menos un /64 (normalmente un /56); se limita la subred entera
      // (express-rate-limit lo rechaza junto a un keyGenerator propio)
      ...(opciones.keyGenerator ? {} : { ipv6Subnet: 56 }),
      ...(o.crearStoreRateLimit ? { store: o.crearStoreRateLimit(prefijo) } : {}),
      ...opciones,
    });

  if (o.trustProxy) app.set('trust proxy', /^\d+$/.test(o.trustProxy) ? Number(o.trustProxy) : o.trustProxy);
  app.disable('x-powered-by');
  app.use(
    helmet({
      // CSP estricta para el frontend servido desde este mismo backend (mitiga XSS e inyección de scripts)
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          // Sin 'unsafe-inline': React aplica style={...} vía CSSOM, que la CSP no bloquea
          styleSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          fontSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          frameAncestors: ["'none'"],
          formAction: ["'self'"],
        },
      },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
  // La app no usa cámara, micrófono, geolocalización ni pagos: se bloquean por si se inyectara código
  app.use((_req, res, next) => {
    res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
    next();
  });
  app.use(compression());

  const api = express.Router();
  // API de solo lectura: cualquier otro método se rechaza antes de llegar a las rutas
  api.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    res.set('Allow', 'GET, HEAD, OPTIONS');
    next(new ErrorHttp(405, 'Método no permitido'));
  });
  api.use(
    cors({
      // Lista blanca estricta: sin orígenes configurados no se habilita CORS para nadie.
      // Las peticiones sin Origin (mismo origen, curl) no necesitan cabeceras CORS.
      origin: (origin, cb) => cb(null, !!origin && (o.corsOrigins ?? []).some((p) => p === origin || p === '*')),
      methods: ['GET'],
      exposedHeaders: ['X-Cache', 'X-Datos-Actualizados'],
    }),
  );
  api.use(
    limitador('general', {
      windowMs: 60_000,
      limit: o.rateLimitPorMinuto ?? 120,
      message: { error: 'Demasiadas peticiones. Espera un momento e intenta de nuevo.' },
    }),
  );

  /**
   * Límite por COSTO: solo cuentan las respuestas que no salieron de caché (las que gastan cuota
   * del ticket). Evita que un cliente agote las 10.000 peticiones diarias variando fecha/organismo/código.
   */
  // "exitosa" = no costó cuota: hit de caché, rechazada por validación, o rechazada por el cliente
  // sin llamar a la API (circuito abierto, cola llena, cuota agotada → res.locals.sinCosto)
  const noCostoCuota = (_req: Request, res: Response) =>
    res.getHeader('X-Cache') === 'HIT' || res.statusCode === 400 || res.locals.sinCosto === true;
  const limiteCosto = limitador('costo', {
    windowMs: 60 * 60_000,
    limit: o.limiteConsultasNuevasPorHora ?? 150,
    skipSuccessfulRequests: true,
    requestWasSuccessful: noCostoCuota,
    message: { error: 'Has hecho demasiadas consultas nuevas en la última hora. Intenta más tarde.' },
  });

  /**
   * Presupuesto GLOBAL de consultas nuevas por hora, sumando a todos los clientes: aunque alguien
   * reparta la carga entre muchas IP (botnet, varios /56 IPv6), no puede agotar la cuota del día
   * en una hora. Sin cabeceras RateLimit: no se publica cuánto le queda al servicio.
   */
  const limiteCostoGlobal = limitador('costo-global', {
    windowMs: 60 * 60_000,
    limit: o.limiteConsultasNuevasGlobalPorHora ?? 1_425,
    keyGenerator: () => 'global',
    standardHeaders: false,
    skipSuccessfulRequests: true,
    requestWasSuccessful: noCostoCuota,
    message: { error: 'El servicio alcanzó su límite de consultas nuevas de esta hora. Intenta más tarde.' },
  });

  /**
   * Límites del análisis con IA: cada análisis nuevo cuesta dinero en la API del modelo. Solo cuentan
   * las peticiones que llegaron a llamarlo (res.locals.llamoModelo); un análisis en caché es gratis.
   */
  const noLlamoModelo = (_req: Request, res: Response) => res.locals.llamoModelo !== true;
  const opcionesAnalisis: Partial<OpcionesRateLimit> = {
    skipSuccessfulRequests: true,
    requestWasSuccessful: noLlamoModelo,
    // Rechazada antes de consultar Mercado Público: no descuenta los límites de costo de la cuota
    handler: (_req, res, _next, opciones) => {
      res.locals.sinCosto = true;
      res.status(opciones.statusCode).json(opciones.message);
    },
  };
  const limiteAnalisis = limitador('analisis', {
    ...opcionesAnalisis,
    windowMs: 60 * 60_000,
    limit: o.limiteAnalisisPorHora ?? 10,
    message: { error: 'Has pedido demasiados análisis nuevos en la última hora. Intenta más tarde.' },
  });
  const limiteAnalisisGlobal = limitador('analisis-global', {
    ...opcionesAnalisis,
    windowMs: 60 * 60_000,
    limit: o.limiteAnalisisGlobalPorHora ?? 100,
    keyGenerator: () => 'global',
    standardHeaders: false,
    message: { error: 'El servicio alcanzó su límite de análisis de esta hora. Intenta más tarde.' },
  });
  // Tope de gasto diario: el horario solo no basta (24 × el límite horario)
  const limiteAnalisisDiario = limitador('analisis-dia', {
    ...opcionesAnalisis,
    windowMs: 24 * 60 * 60_000,
    limit: o.limiteAnalisisGlobalPorDia ?? 300,
    keyGenerator: () => 'global',
    standardHeaders: false,
    message: { error: 'El servicio alcanzó su límite de análisis de hoy. Intenta mañana.' },
  });

  // ─── Rutas ───────────────────────────────────────────────────────

  api.get('/salud', (_req, res) => {
    res.json({ ok: true, modo: o.modoMock ? 'mock' : 'real', hoy: hoyEnChile(), analisis: !!o.analizador });
  });

  // Intentos fallidos de token de admin por IP: frena la fuerza bruta sobre ADMIN_TOKEN
  const limiteAdmin = limitador('admin', {
    windowMs: 15 * 60_000,
    limit: 10,
    skipSuccessfulRequests: true,
    // Solo cuenta si se envió Authorization y no resultó válido
    requestWasSuccessful: (req) => !req.get('authorization') || esAdmin(req, o.tokenAdmin),
    message: { error: 'Demasiados intentos de autenticación. Intenta más tarde.' },
  });

  api.get('/estado', limiteAdmin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const modo = o.modoMock ? 'mock' : 'real';
    const estado = await servicio.estado();
    if (esAdmin(req, o.tokenAdmin)) {
      res.json({ modo, ...estado });
      return;
    }
    // Público: solo el nivel de uso. Las cifras exactas y la caché ayudan a planificar abuso de la cuota.
    const { usadas, limite } = estado.cuota;
    res.json({ modo, cuota: { porcentaje: Math.min(100, Math.round((usadas / limite) * 100)) } });
  });

  api.use(['/licitaciones', '/ordenes-compra', '/proveedores'], limiteCosto, limiteCostoGlobal);

  api.get('/licitaciones', async (req, res) => {
    const q = parsear(QueryLicitaciones, req.query);
    const r = await servicio.buscarLicitaciones(q);
    cacheHttp(res, 120, r.meta.desdeCache, r.meta.actualizado);
    res.json(r);
  });

  api.get('/licitaciones/:codigo', async (req, res) => {
    const codigo = parsear(CodigoParam, req.params.codigo);
    const { valor, desdeCache, actualizado } = await servicio.licitacion(codigo);
    // Antes del 404: un 404 servido desde caché no debe contar como consulta nueva (limiteCosto)
    cacheHttp(res, valor ? 300 : 60, desdeCache, actualizado); // 404: caché corta (puede publicarse luego)
    if (!valor) throw new ErrorHttp(404, `No se encontró la licitación ${codigo}`);
    res.json(valor);
  });

  api.get('/licitaciones/:codigo/analisis', limiteAnalisis, limiteAnalisisGlobal, limiteAnalisisDiario, async (req, res) => {
    if (!o.analizador) throw new ErrorHttp(404, 'El análisis con IA no está habilitado en este servidor');
    const codigo = parsear(CodigoParam, req.params.codigo);
    const lic = await servicio.licitacion(codigo);
    // X-Cache refleja la consulta a Mercado Público (es lo que mide limiteCosto)
    res.set('X-Cache', lic.desdeCache ? 'HIT' : 'MISS');
    if (!lic.valor) throw new ErrorHttp(404, `No se encontró la licitación ${codigo}`);
    const r = await o.analizador.analizar(lic.valor, () => {
      res.locals.llamoModelo = true;
    });
    // Privado: el análisis no cambia por usuario, pero no conviene que lo guarden CDNs intermedios
    res.set('Cache-Control', 'private, max-age=3600');
    res.set('X-Analisis-Cache', r.desdeCache ? 'HIT' : 'MISS');
    res.json({ ...r.valor, desdeCache: r.desdeCache });
  });

  api.get('/ordenes-compra', async (req, res) => {
    const q = parsear(QueryOrdenes, req.query);
    const r = await servicio.buscarOrdenes(q);
    cacheHttp(res, 120, r.meta.desdeCache, r.meta.actualizado);
    res.json(r);
  });

  api.get('/ordenes-compra/:codigo', async (req, res) => {
    const codigo = parsear(CodigoParam, req.params.codigo);
    const { valor, desdeCache, actualizado } = await servicio.ordenCompra(codigo);
    // Antes del 404: un 404 servido desde caché no debe contar como consulta nueva (limiteCosto)
    cacheHttp(res, valor ? 300 : 60, desdeCache, actualizado); // 404: caché corta (puede publicarse luego)
    if (!valor) throw new ErrorHttp(404, `No se encontró la orden de compra ${codigo}`);
    res.json(valor);
  });

  api.get('/proveedores/:rut', async (req, res) => {
    const rut = String(req.params.rut);
    if (!RutParam.test(rut) || !validarRut(rut)) throw new ErrorHttp(400, 'RUT inválido. Revisa el dígito verificador.');
    const { valor, desdeCache, actualizado } = await servicio.proveedor(rut);
    // Antes del 404: un 404 servido desde caché no debe contar como consulta nueva (limiteCosto)
    cacheHttp(res, valor ? 3600 : 60, desdeCache, actualizado); // 404: caché corta (puede publicarse luego)
    if (!valor) throw new ErrorHttp(404, 'El RUT no está registrado como proveedor en Mercado Público');
    res.json(valor);
  });

  api.get('/compradores', async (req, res) => {
    const q = parsear(QueryCompradores, req.query);
    const r = await servicio.compradores(q.q, q.pagina, q.porPagina);
    cacheHttp(res, 3600, r.meta.desdeCache, r.meta.actualizado);
    res.json(r);
  });

  api.get('/openapi.json', (_req, res) => {
    res.json(openapi);
  });

  api.use((_req, _res, next) => next(new ErrorHttp(404, 'Ruta no encontrada')));

  app.use('/api/v1', api);

  // Servir el frontend compilado desde el mismo backend (opcional, para despliegue en un solo servicio)
  if (o.webDist && existsSync(o.webDist)) {
    const dist = path.resolve(o.webDist);
    app.use(express.static(dist, { index: false, maxAge: '1h' }));
    app.get(/^(?!\/api\/).*/, (_req, res) => {
      res.set('Cache-Control', 'no-cache');
      res.sendFile(path.join(dist, 'index.html'));
    });
  }

  // ─── Manejo de errores ───────────────────────────────────────────

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ErrorHttp) {
      res.status(err.status).json({ error: err.message, detalles: err.detalles });
      return;
    }
    if (err instanceof AgentesError) {
      if (err.reintentarSeg) res.set('Retry-After', String(err.reintentarSeg));
      res.status(err.status).json({ error: err.message });
      return;
    }
    if (err instanceof CuotaAgotadaError) {
      res.locals.sinCosto = true; // rechazada antes de llamar a la API
      res.status(429).json({ error: 'Se agotó la cuota diaria de consultas a Mercado Público. Vuelve mañana.' });
      return;
    }
    if (err instanceof ServicioNoDisponibleError) {
      // Circuito abierto o cola llena: no se llamó a la API, así que no descuenta los límites de costo.
      // Si contara, con Mercado Público caído el tráfico normal agotaría el presupuesto global.
      res.locals.sinCosto = true;
      res.set('Retry-After', '30');
      res.status(503).json({ error: err.message });
      return;
    }
    if (err instanceof MercadoPublicoError) {
      // No reenviar el texto crudo de la API oficial: puede revelar el estado del ticket o datos internos.
      console.error(`[MP] error status=${err.status ?? '-'} codigo=${err.codigo ?? '-'}: ${err.message}`);
      const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 502;
      res.status(status).json({
        error: status === 502 ? 'Mercado Público no respondió correctamente. Intenta nuevamente en unos minutos.' : 'La consulta no pudo procesarse.',
      });
      return;
    }
    // Errores 4xx de Express/body-parser (p. ej. URL mal codificada '%E0%A4%A'): no son fallos del servidor
    const st = (err as { status?: unknown; statusCode?: unknown })?.status ?? (err as { statusCode?: unknown })?.statusCode;
    if (typeof st === 'number' && st >= 400 && st < 500) {
      res.status(st).json({ error: 'Petición inválida' });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Error interno del servidor' });
  });

  return app;
}
