import type { Redis } from 'ioredis';
import { CircuitoRedis, redisListo } from './redis.js';

export interface ResultadoCache<T> {
  valor: T;
  desdeCache: boolean;
  actualizado: Date;
}

export interface EstadisticasCache {
  tipo: 'memoria' | 'redis';
  entradas?: number;
  /** Solo memoria: tamaño aproximado ocupado (caracteres de JSON). */
  tamano?: number;
  aciertos: number;
  fallos: number;
  tasaAcierto: number;
  /** Solo Redis: si la última operación contra Redis funcionó. */
  disponible?: boolean;
}

/** Caché con TTL y deduplicación de cargas. Implementaciones: memoria (una instancia) o Redis (varias). */
export interface Cache {
  obtener<T>(clave: string, ttlMs: number, cargar: () => Promise<T>): Promise<ResultadoCache<T>>;
  limpiar(): Promise<void>;
  estadisticas(): Promise<EstadisticasCache>;
}

const tasa = (aciertos: number, fallos: number) => {
  const total = aciertos + fallos;
  return total ? Math.round((aciertos / total) * 1000) / 10 : 0;
};

/**
 * Caché en memoria con TTL, límite de entradas (LRU) y deduplicación de peticiones en vuelo:
 * si 50 usuarios piden lo mismo a la vez, solo se hace UNA llamada a Mercado Público.
 * Sirve para una sola instancia; con varias usa CacheRedis.
 */
export class CacheMemoria implements Cache {
  private datos = new Map<string, { valor: unknown; expira: number; creado: number; tamano: number }>();
  private enVuelo = new Map<string, Promise<unknown>>();
  private aciertos = 0;
  private fallos = 0;
  private tamanoTotal = 0;

  /**
   * @param maxEntradas tope de entradas
   * @param maxTamano tope aproximado de tamaño (caracteres del JSON; en heap ocupa unas 4-5 veces
   *   más). Por defecto 15 M ≈ 70 MB, holgado bajo el mem_limit de 512 MB.
   */
  constructor(
    private readonly maxEntradas = 500,
    private readonly maxTamano = 15_000_000,
  ) {}

  private quitar(clave: string) {
    const e = this.datos.get(clave);
    if (!e) return;
    this.tamanoTotal -= e.tamano;
    this.datos.delete(clave);
  }

  async obtener<T>(clave: string, ttlMs: number, cargar: () => Promise<T>): Promise<ResultadoCache<T>> {
    const e = this.datos.get(clave);
    if (e && e.expira > Date.now()) {
      this.aciertos++;
      // reordenar para que funcione como LRU
      this.datos.delete(clave);
      this.datos.set(clave, e);
      return { valor: e.valor as T, desdeCache: true, actualizado: new Date(e.creado) };
    }

    const pendiente = this.enVuelo.get(clave) as Promise<T> | undefined;
    if (pendiente) {
      this.aciertos++;
      const valor = await pendiente;
      return { valor, desdeCache: true, actualizado: new Date() };
    }

    this.fallos++;
    const p = cargar();
    this.enVuelo.set(clave, p);
    try {
      const valor = await p;
      const ahora = Date.now();
      const tamano = JSON.stringify(valor ?? null).length;
      this.quitar(clave);
      // Un valor que por sí solo supera el tope no se guarda (se responde igual)
      if (tamano <= this.maxTamano) {
        this.datos.set(clave, { valor, expira: ahora + ttlMs, creado: ahora, tamano });
        this.tamanoTotal += tamano;
      }
      while (this.datos.size > this.maxEntradas || this.tamanoTotal > this.maxTamano) {
        const primera = this.datos.keys().next().value;
        if (primera === undefined) break;
        this.quitar(primera);
      }
      return { valor, desdeCache: false, actualizado: new Date(ahora) };
    } finally {
      this.enVuelo.delete(clave);
    }
  }

  async limpiar() {
    this.datos.clear();
    this.tamanoTotal = 0;
  }

  async estadisticas(): Promise<EstadisticasCache> {
    return {
      tipo: 'memoria',
      entradas: this.datos.size,
      tamano: this.tamanoTotal,
      aciertos: this.aciertos,
      fallos: this.fallos,
      tasaAcierto: tasa(this.aciertos, this.fallos),
    };
  }
}

export interface OpcionesCacheRedis {
  /** Prefijo de todas las claves (permite compartir un Redis entre entornos). */
  prefijo?: string;
  /** Cuánto dura el candado de carga (ms): debe superar lo que tarda la consulta más lenta. */
  candadoMs?: number;
  /** Cuánto espera una instancia a que otra termine de cargar la misma clave antes de cargarla ella. */
  esperaMaxMs?: number;
  /** Respaldo cuando Redis no responde (por defecto, caché en memoria). */
  respaldo?: Cache;
  log?: (mensaje: string) => void;
  /** Breaker compartido con rate limits y cuota (por defecto, uno propio de 15 s). */
  circuito?: CircuitoRedis;
  /**
   * Segundos (en ms) que cada instancia guarda localmente lo leído de Redis. 0 = sin L1.
   * Por defecto 30 s: los datos pueden llegar hasta 30 s más tarde a otra instancia.
   */
  l1Ms?: number;
}

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Caché compartida en Redis para varias instancias del backend.
 *
 * - Valores en JSON con expiración nativa de Redis (PX).
 * - Deduplicación local (mismo proceso) y distribuida: un candado SET NX hace que solo una
 *   instancia consulte Mercado Público; las demás esperan el resultado (protege la cuota).
 * - Si Redis falla, degrada a la caché de respaldo en memoria: la API sigue respondiendo.
 */
export class CacheRedis implements Cache {
  private readonly prefijo: string;
  private readonly candadoMs: number;
  private readonly esperaMaxMs: number;
  private readonly respaldo: Cache;
  private readonly log: (m: string) => void;
  private readonly circuito: CircuitoRedis;
  private readonly l1Ms: number;
  private readonly l1: CacheMemoria;
  private enVuelo = new Map<string, Promise<ResultadoCache<unknown>>>();
  private disponible = true;

  constructor(private readonly redis: Redis, o: OpcionesCacheRedis = {}) {
    this.prefijo = o.prefijo ?? 'mp:cache:';
    this.candadoMs = o.candadoMs ?? 45_000;
    this.esperaMaxMs = o.esperaMaxMs ?? 35_000;
    // El respaldo solo cubre caídas de Redis: más chico que una caché principal en memoria
    this.respaldo = o.respaldo ?? new CacheMemoria(200, 5_000_000);
    this.log = o.log ?? ((m) => console.warn(m));
    this.circuito = o.circuito ?? new CircuitoRedis(redis);
    this.l1Ms = o.l1Ms ?? 30_000;
    this.l1 = new CacheMemoria(200, 10_000_000);
  }

  private k(clave: string) {
    return `${this.prefijo}${clave}`;
  }

  private fallo(op: string, e: unknown) {
    if (this.disponible) this.log(`[cache] Redis no disponible (${op}): ${(e as Error)?.message ?? e}. Usando memoria.`);
    this.disponible = false;
    // Circuit breaker: si Redis está lento o colgado, no se le vuelve a preguntar por un rato
    this.circuito.abrir();
  }

  /** Redis conectado y sin fallos recientes. */
  private usable() {
    return this.circuito.usable();
  }

  private async leer<T>(clave: string): Promise<{ valor: T; creado: number } | null> {
    const crudo = await this.redis.get(this.k(clave));
    this.disponible = true;
    return crudo ? (JSON.parse(crudo) as { valor: T; creado: number }) : null;
  }

  private contar(campo: 'aciertos' | 'fallos') {
    this.redis.hincrby(`${this.prefijo}__stats`, campo, 1).catch(() => undefined);
  }

  async obtener<T>(clave: string, ttlMs: number, cargar: () => Promise<T>): Promise<ResultadoCache<T>> {
    // Sin conexión lista o con fallos recientes se va directo a memoria, sin esperar timeouts
    if (!this.usable()) {
      if (!redisListo(this.redis)) this.fallo('desconectado', new Error(this.redis.status));
      return this.respaldo.obtener(clave, ttlMs, cargar);
    }
    // L1 local de pocos segundos delante de Redis: evita GET + JSON.parse de listas de varios MB en
    // cada petición y mantiene la misma referencia del valor (permite memorizar cálculos sobre él).
    if (this.l1Ms > 0) {
      const r = await this.l1.obtener(clave, Math.min(ttlMs, this.l1Ms), () => this.obtenerCompartido(clave, ttlMs, cargar));
      if (!r.desdeCache) return r.valor;
      this.contar('aciertos');
      return { ...r.valor, desdeCache: true };
    }
    return this.obtenerCompartido(clave, ttlMs, cargar);
  }

  private async obtenerCompartido<T>(clave: string, ttlMs: number, cargar: () => Promise<T>): Promise<ResultadoCache<T>> {
    let guardado: { valor: T; creado: number } | null;
    try {
      guardado = await this.leer<T>(clave);
    } catch (e) {
      this.fallo('get', e);
      return this.respaldo.obtener(clave, ttlMs, cargar);
    }
    if (guardado) {
      this.contar('aciertos');
      return { valor: guardado.valor, desdeCache: true, actualizado: new Date(guardado.creado) };
    }

    const pendiente = this.enVuelo.get(clave) as Promise<ResultadoCache<T>> | undefined;
    if (pendiente) {
      const r = await pendiente;
      return { ...r, desdeCache: true };
    }

    const p = this.cargarConCandado(clave, ttlMs, cargar);
    this.enVuelo.set(clave, p);
    try {
      return await p;
    } finally {
      this.enVuelo.delete(clave);
    }
  }

  private async cargarConCandado<T>(clave: string, ttlMs: number, cargar: () => Promise<T>): Promise<ResultadoCache<T>> {
    const candado = this.k(`__lock:${clave}`);
    const token = `${process.pid}:${Math.random().toString(36).slice(2)}`;
    const acierto = (g: { valor: T; creado: number }): ResultadoCache<T> => {
      this.contar('aciertos');
      return { valor: g.valor, desdeCache: true, actualizado: new Date(g.creado) };
    };
    const limite = Date.now() + this.esperaMaxMs;
    let tengoCandado = false;

    // Solo se carga con el candado tomado. Si el dueño lo suelta (terminó o falló), se relee el
    // valor y se vuelve a intentar SET NX: así nunca cargan dos instancias a la vez.
    // Se carga sin candado únicamente si Redis falla o vence la espera máxima.
    try {
      espera: for (;;) {
        tengoCandado = (await this.redis.set(candado, token, 'PX', this.candadoMs, 'NX')) === 'OK';
        // Doble verificación: otra instancia pudo guardar el valor y soltar el candado entre
        // nuestra última lectura y el SET NX.
        const g = await this.leer<T>(clave);
        if (g) {
          if (tengoCandado) await this.soltar(candado, token);
          return acierto(g);
        }
        if (tengoCandado) break;

        // Otra instancia está consultando: esperar su resultado en vez de gastar cuota
        let pausa = 50;
        while (Date.now() < limite) {
          await esperar(pausa);
          pausa = Math.min(pausa * 2, 500);
          const g2 = await this.leer<T>(clave);
          if (g2) return acierto(g2);
          if (!(await this.redis.exists(candado))) continue espera; // se liberó: reintentar tomarlo
        }
        break; // espera vencida
      }
    } catch (e) {
      this.fallo('lock', e);
    }

    this.contar('fallos');
    try {
      const valor = await cargar();
      const creado = Date.now();
      try {
        await this.redis.set(this.k(clave), JSON.stringify({ valor, creado }), 'PX', ttlMs);
      } catch (e) {
        this.fallo('set', e);
      }
      return { valor, desdeCache: false, actualizado: new Date(creado) };
    } finally {
      if (tengoCandado) void this.soltar(candado, token);
    }
  }

  /** Libera el candado solo si sigue siendo nuestro. */
  private soltar(candado: string, token: string) {
    return this.redis
      .eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0", 1, candado, token)
      .catch(() => undefined);
  }

  async limpiar() {
    await this.respaldo.limpiar();
    await this.l1.limpiar();
    let cursor = '0';
    do {
      const [sig, claves] = await this.redis.scan(cursor, 'MATCH', `${this.prefijo}*`, 'COUNT', 500);
      if (claves.length) await this.redis.del(...claves);
      cursor = sig;
    } while (cursor !== '0');
  }

  async estadisticas(): Promise<EstadisticasCache> {
    try {
      const s = await this.circuito.ejecutar((r) => r.hgetall(`${this.prefijo}__stats`));
      const aciertos = Number(s.aciertos ?? 0);
      const fallos = Number(s.fallos ?? 0);
      this.disponible = true;
      return { tipo: 'redis', aciertos, fallos, tasaAcierto: tasa(aciertos, fallos), disponible: true };
    } catch {
      return { ...(await this.respaldo.estadisticas()), tipo: 'redis', disponible: false };
    }
  }
}
