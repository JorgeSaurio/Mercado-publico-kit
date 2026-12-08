import pg from 'pg';
import type { Empresa, Licitacion, OrdenCompra } from '@mp/sdk';

/**
 * Persistencia del histórico en Postgres.
 *
 * Objetivos:
 * - Que los agentes/analítica consulten el histórico sin gastar la cuota diaria del ticket.
 * - Servir el detalle guardado si Mercado Público falla o se agota la cuota.
 *
 * Ley 21.719: se guardan datos minimizados (sin contactos de funcionarios ni de proveedores, ni
 * RUT/dirección de proveedores: ver licitacionParaHistorico/ordenParaHistorico en servicio.ts).
 * Sí queda el nombre del proveedor y su código de Mercado Público, que pueden corresponder a una
 * persona natural: por eso hay plazo de retención (purgarAntiguos, HISTORICO_RETENCION_DIAS).
 * No se guardan búsquedas por RUT.
 */

export interface Guardado<T> {
  valor: T;
  actualizado: Date;
}

export interface Repositorio {
  guardarLicitaciones(items: Licitacion[]): Promise<void>;
  guardarLicitacionDetalle(l: Licitacion): Promise<void>;
  licitacionDetalle(codigo: string): Promise<Guardado<Licitacion> | null>;
  guardarOrdenes(items: OrdenCompra[]): Promise<void>;
  guardarOrdenDetalle(o: OrdenCompra): Promise<void>;
  ordenDetalle(codigo: string): Promise<Guardado<OrdenCompra> | null>;
  guardarCompradores(items: Empresa[]): Promise<void>;
  /** Elimina lo no actualizado en los últimos `dias` días. Devuelve cuántas filas borró. */
  purgarAntiguos(dias: number, lote?: number): Promise<number>;
  disponible(): Promise<boolean>;
  cerrar(): Promise<void>;
}

// ─── Migraciones ────────────────────────────────────────────────────
// Solo se agregan al final; nunca se edita una ya publicada.

export const MIGRACIONES: { version: number; nombre: string; sql: string }[] = [
  {
    version: 1,
    nombre: 'historico inicial',
    sql: `
      CREATE TABLE licitaciones (
        codigo              text PRIMARY KEY,
        nombre              text NOT NULL,
        codigo_estado       integer NOT NULL,
        fecha_cierre        timestamp,          -- hora de Chile continental, sin zona (como la entrega la API)
        codigo_organismo    text,
        nombre_organismo    text,
        monto_estimado      numeric,
        detalle             jsonb,
        detalle_actualizado timestamptz,
        primera_vez         timestamptz NOT NULL DEFAULT now(),
        actualizado         timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX licitaciones_estado_idx    ON licitaciones (codigo_estado);
      CREATE INDEX licitaciones_cierre_idx    ON licitaciones (fecha_cierre);
      CREATE INDEX licitaciones_organismo_idx ON licitaciones (codigo_organismo);

      CREATE TABLE ordenes_compra (
        codigo              text PRIMARY KEY,
        nombre              text NOT NULL,
        codigo_estado       integer NOT NULL,
        codigo_licitacion   text,
        codigo_organismo    text,
        nombre_organismo    text,
        codigo_proveedor    text,
        nombre_proveedor    text,
        total               numeric,
        moneda              text,
        fecha_creacion      timestamp,
        detalle             jsonb,
        detalle_actualizado timestamptz,
        primera_vez         timestamptz NOT NULL DEFAULT now(),
        actualizado         timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX ordenes_estado_idx     ON ordenes_compra (codigo_estado);
      CREATE INDEX ordenes_organismo_idx  ON ordenes_compra (codigo_organismo);
      CREATE INDEX ordenes_proveedor_idx  ON ordenes_compra (codigo_proveedor);
      CREATE INDEX ordenes_licitacion_idx ON ordenes_compra (codigo_licitacion);
      CREATE INDEX ordenes_creacion_idx   ON ordenes_compra (fecha_creacion);

      CREATE TABLE compradores (
        codigo      text PRIMARY KEY,
        nombre      text NOT NULL,
        actualizado timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
];

const LOCK_MIGRACIONES = 72_104_001; // pg_advisory_xact_lock: evita que dos instancias migren a la vez

export async function migrar(pool: pg.Pool, log: (m: string) => void = console.log) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock($1)', [LOCK_MIGRACIONES]);
    await c.query(`CREATE TABLE IF NOT EXISTS schema_migraciones (
      version integer PRIMARY KEY, nombre text NOT NULL, aplicada timestamptz NOT NULL DEFAULT now())`);
    const { rows } = await c.query<{ version: number }>('SELECT version FROM schema_migraciones');
    const aplicadas = new Set(rows.map((r) => r.version));
    for (const m of MIGRACIONES) {
      if (aplicadas.has(m.version)) continue;
      await c.query(m.sql);
      await c.query('INSERT INTO schema_migraciones (version, nombre) VALUES ($1, $2)', [m.version, m.nombre]);
      log(`[db] migración ${m.version} aplicada: ${m.nombre}`);
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export function crearPool(url: string) {
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    application_name: 'mp-api',
  });
  // Un error en una conexión inactiva no debe tumbar el proceso
  pool.on('error', (e) => console.error(`[db] ${e.message}`));
  return pool;
}

// ─── Utilidades ─────────────────────────────────────────────────────

/** Fechas de la API ('2024-05-10T15:00:00'); cualquier otra cosa se guarda como null. */
const fechaSql = (f?: string | null) => (f && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(f) ? f : null);
const num = (n?: number | null) => (typeof n === 'number' && Number.isFinite(n) ? n : null);
const LOTE = 1_000;

/** Divide en lotes sin códigos repetidos (ON CONFLICT no admite tocar la misma fila dos veces). */
function lotes<T extends { codigo: string }>(items: T[]) {
  const unicos = [...new Map(items.map((i) => [i.codigo, i])).values()];
  const r: T[][] = [];
  for (let i = 0; i < unicos.length; i += LOTE) r.push(unicos.slice(i, i + LOTE));
  return r;
}

// ─── Repositorio Postgres ───────────────────────────────────────────

export class RepositorioPg implements Repositorio {
  constructor(private readonly pool: pg.Pool) {}

  async guardarLicitaciones(items: Licitacion[]) {
    const filas = items
      .filter((l) => l?.CodigoExterno && l.Nombre != null)
      .map((l) => ({ codigo: l.CodigoExterno, nombre: l.Nombre, codigo_estado: l.CodigoEstado, fecha_cierre: fechaSql(l.FechaCierre) }));
    for (const lote of lotes(filas)) {
      // Las listas traen datos básicos: no tocan el detalle ya guardado
      await this.pool.query(
        `INSERT INTO licitaciones (codigo, nombre, codigo_estado, fecha_cierre)
         SELECT codigo, nombre, codigo_estado, fecha_cierre
         FROM jsonb_to_recordset($1::jsonb) AS x(codigo text, nombre text, codigo_estado int, fecha_cierre timestamp)
         ON CONFLICT (codigo) DO UPDATE SET
           nombre = EXCLUDED.nombre,
           codigo_estado = EXCLUDED.codigo_estado,
           fecha_cierre = COALESCE(EXCLUDED.fecha_cierre, licitaciones.fecha_cierre),
           actualizado = now()`,
        [JSON.stringify(lote)],
      );
    }
  }

  async guardarLicitacionDetalle(l: Licitacion) {
    await this.pool.query(
      `INSERT INTO licitaciones (codigo, nombre, codigo_estado, fecha_cierre, codigo_organismo, nombre_organismo,
                                 monto_estimado, detalle, detalle_actualizado)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
       ON CONFLICT (codigo) DO UPDATE SET
         nombre = EXCLUDED.nombre, codigo_estado = EXCLUDED.codigo_estado,
         fecha_cierre = COALESCE(EXCLUDED.fecha_cierre, licitaciones.fecha_cierre),
         codigo_organismo = EXCLUDED.codigo_organismo, nombre_organismo = EXCLUDED.nombre_organismo,
         monto_estimado = EXCLUDED.monto_estimado, detalle = EXCLUDED.detalle,
         detalle_actualizado = now(), actualizado = now()`,
      [
        l.CodigoExterno,
        l.Nombre,
        l.CodigoEstado,
        fechaSql(l.FechaCierre ?? l.Fechas?.FechaCierre),
        l.Comprador?.CodigoOrganismo ?? null,
        l.Comprador?.NombreOrganismo ?? null,
        num(l.MontoEstimado),
        JSON.stringify(l),
      ],
    );
  }

  async licitacionDetalle(codigo: string) {
    const { rows } = await this.pool.query<{ detalle: Licitacion; detalle_actualizado: Date }>(
      'SELECT detalle, detalle_actualizado FROM licitaciones WHERE codigo = $1 AND detalle IS NOT NULL',
      [codigo],
    );
    return rows[0] ? { valor: rows[0].detalle, actualizado: rows[0].detalle_actualizado } : null;
  }

  async guardarOrdenes(items: OrdenCompra[]) {
    const filas = items
      .filter((o) => o?.Codigo && o.Nombre != null)
      .map((o) => ({ codigo: o.Codigo, nombre: o.Nombre, codigo_estado: o.CodigoEstado }));
    for (const lote of lotes(filas)) {
      await this.pool.query(
        `INSERT INTO ordenes_compra (codigo, nombre, codigo_estado)
         SELECT codigo, nombre, codigo_estado
         FROM jsonb_to_recordset($1::jsonb) AS x(codigo text, nombre text, codigo_estado int)
         ON CONFLICT (codigo) DO UPDATE SET
           nombre = EXCLUDED.nombre, codigo_estado = EXCLUDED.codigo_estado, actualizado = now()`,
        [JSON.stringify(lote)],
      );
    }
  }

  async guardarOrdenDetalle(o: OrdenCompra) {
    await this.pool.query(
      `INSERT INTO ordenes_compra (codigo, nombre, codigo_estado, codigo_licitacion, codigo_organismo, nombre_organismo,
                                   codigo_proveedor, nombre_proveedor, total, moneda, fecha_creacion, detalle, detalle_actualizado)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
       ON CONFLICT (codigo) DO UPDATE SET
         nombre = EXCLUDED.nombre, codigo_estado = EXCLUDED.codigo_estado,
         codigo_licitacion = EXCLUDED.codigo_licitacion, codigo_organismo = EXCLUDED.codigo_organismo,
         nombre_organismo = EXCLUDED.nombre_organismo, codigo_proveedor = EXCLUDED.codigo_proveedor,
         nombre_proveedor = EXCLUDED.nombre_proveedor, total = EXCLUDED.total, moneda = EXCLUDED.moneda,
         fecha_creacion = EXCLUDED.fecha_creacion, detalle = EXCLUDED.detalle,
         detalle_actualizado = now(), actualizado = now()`,
      [
        o.Codigo,
        o.Nombre,
        o.CodigoEstado,
        o.CodigoLicitacion || null,
        o.Comprador?.CodigoOrganismo ?? null,
        o.Comprador?.NombreOrganismo ?? null,
        o.Proveedor?.Codigo ?? null,
        o.Proveedor?.Nombre ?? null,
        num(o.Total),
        o.TipoMoneda ?? null,
        fechaSql(o.Fechas?.FechaCreacion),
        JSON.stringify(o),
      ],
    );
  }

  async ordenDetalle(codigo: string) {
    const { rows } = await this.pool.query<{ detalle: OrdenCompra; detalle_actualizado: Date }>(
      'SELECT detalle, detalle_actualizado FROM ordenes_compra WHERE codigo = $1 AND detalle IS NOT NULL',
      [codigo],
    );
    return rows[0] ? { valor: rows[0].detalle, actualizado: rows[0].detalle_actualizado } : null;
  }

  async guardarCompradores(items: Empresa[]) {
    const filas = items
      .filter((c) => c?.CodigoEmpresa && c.NombreEmpresa != null)
      .map((c) => ({ codigo: c.CodigoEmpresa, nombre: c.NombreEmpresa }));
    for (const lote of lotes(filas)) {
      await this.pool.query(
        `INSERT INTO compradores (codigo, nombre)
         SELECT codigo, nombre FROM jsonb_to_recordset($1::jsonb) AS x(codigo text, nombre text)
         ON CONFLICT (codigo) DO UPDATE SET nombre = EXCLUDED.nombre, actualizado = now()`,
        [JSON.stringify(lote)],
      );
    }
  }

  /**
   * Borra por lotes: cada DELETE es corto (no choca con statement_timeout ni bloquea mucho rato),
   * así la purga avanza aunque la tabla tenga millones de filas vencidas.
   */
  async purgarAntiguos(dias: number, lote = 5_000) {
    let borradas = 0;
    for (const tabla of ['licitaciones', 'ordenes_compra', 'compradores']) {
      for (;;) {
        const r = await this.pool.query(
          `DELETE FROM ${tabla} WHERE ctid IN (
             SELECT ctid FROM ${tabla} WHERE actualizado < now() - make_interval(days => $1) LIMIT $2)`,
          [dias, lote],
        );
        borradas += r.rowCount ?? 0;
        if ((r.rowCount ?? 0) < lote) break;
      }
    }
    return borradas;
  }

  async disponible() {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async cerrar() {
    await this.pool.end();
  }
}
