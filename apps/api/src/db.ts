import pg from 'pg';
import type { Company, PurchaseOrder, Tender } from '@mp/sdk';

/**
 * History persistence in Postgres.
 *
 * Goals:
 * - Let agents/analytics query the history without spending the ticket's daily quota.
 * - Serve the stored detail if Mercado Público fails or the quota runs out.
 *
 * Chilean Law 21.719: minimized data is stored (no contacts of officials or suppliers, nor supplier
 * RUT/address: see tenderForHistory/purchaseOrderForHistory in service.ts). The supplier's name and
 * its Mercado Público code do remain, and may belong to a natural person: hence the retention
 * period (purgeOld, HISTORY_RETENTION_DAYS). Lookups by RUT are never stored.
 */

export interface Stored<T> {
  value: T;
  updatedAt: Date;
}

export interface Repository {
  saveTenders(items: Tender[]): Promise<void>;
  saveTenderDetail(t: Tender): Promise<void>;
  tenderDetail(code: string): Promise<Stored<Tender> | null>;
  savePurchaseOrders(items: PurchaseOrder[]): Promise<void>;
  savePurchaseOrderDetail(o: PurchaseOrder): Promise<void>;
  purchaseOrderDetail(code: string): Promise<Stored<PurchaseOrder> | null>;
  saveBuyers(items: Company[]): Promise<void>;
  /** Deletes whatever was not updated in the last `days` days. Returns how many rows it deleted. */
  purgeOld(days: number, batch?: number): Promise<number>;
  available(): Promise<boolean>;
  close(): Promise<void>;
}

// ─── Migrations ─────────────────────────────────────────────────────
// Only appended at the end; a published one is never edited.

export const MIGRATIONS: { version: number; name: string; sql: string }[] = [
  {
    version: 1,
    name: 'historico inicial',
    sql: `
      CREATE TABLE licitaciones (
        codigo              text PRIMARY KEY,
        nombre              text NOT NULL,
        codigo_estado       integer NOT NULL,
        fecha_cierre        timestamp,          -- continental Chile time, no zone (as the API returns it)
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
  {
    version: 2,
    name: 'english names',
    sql: `
      ALTER TABLE licitaciones RENAME TO tenders;
      ALTER TABLE tenders RENAME COLUMN codigo TO code;
      ALTER TABLE tenders RENAME COLUMN nombre TO name;
      ALTER TABLE tenders RENAME COLUMN codigo_estado TO status_code;
      ALTER TABLE tenders RENAME COLUMN fecha_cierre TO closing_date;
      ALTER TABLE tenders RENAME COLUMN codigo_organismo TO buyer_code;
      ALTER TABLE tenders RENAME COLUMN nombre_organismo TO buyer_name;
      ALTER TABLE tenders RENAME COLUMN monto_estimado TO estimated_amount;
      ALTER TABLE tenders RENAME COLUMN detalle TO detail;
      ALTER TABLE tenders RENAME COLUMN detalle_actualizado TO detail_updated_at;
      ALTER TABLE tenders RENAME COLUMN primera_vez TO first_seen_at;
      ALTER TABLE tenders RENAME COLUMN actualizado TO updated_at;
      ALTER INDEX licitaciones_pkey RENAME TO tenders_pkey;
      ALTER INDEX licitaciones_estado_idx RENAME TO tenders_status_idx;
      ALTER INDEX licitaciones_cierre_idx RENAME TO tenders_closing_idx;
      ALTER INDEX licitaciones_organismo_idx RENAME TO tenders_buyer_idx;

      ALTER TABLE ordenes_compra RENAME TO purchase_orders;
      ALTER TABLE purchase_orders RENAME COLUMN codigo TO code;
      ALTER TABLE purchase_orders RENAME COLUMN nombre TO name;
      ALTER TABLE purchase_orders RENAME COLUMN codigo_estado TO status_code;
      ALTER TABLE purchase_orders RENAME COLUMN codigo_licitacion TO tender_code;
      ALTER TABLE purchase_orders RENAME COLUMN codigo_organismo TO buyer_code;
      ALTER TABLE purchase_orders RENAME COLUMN nombre_organismo TO buyer_name;
      ALTER TABLE purchase_orders RENAME COLUMN codigo_proveedor TO supplier_code;
      ALTER TABLE purchase_orders RENAME COLUMN nombre_proveedor TO supplier_name;
      ALTER TABLE purchase_orders RENAME COLUMN moneda TO currency;
      ALTER TABLE purchase_orders RENAME COLUMN fecha_creacion TO created_date;
      ALTER TABLE purchase_orders RENAME COLUMN detalle TO detail;
      ALTER TABLE purchase_orders RENAME COLUMN detalle_actualizado TO detail_updated_at;
      ALTER TABLE purchase_orders RENAME COLUMN primera_vez TO first_seen_at;
      ALTER TABLE purchase_orders RENAME COLUMN actualizado TO updated_at;
      ALTER INDEX ordenes_compra_pkey RENAME TO purchase_orders_pkey;
      ALTER INDEX ordenes_estado_idx RENAME TO purchase_orders_status_idx;
      ALTER INDEX ordenes_organismo_idx RENAME TO purchase_orders_buyer_idx;
      ALTER INDEX ordenes_proveedor_idx RENAME TO purchase_orders_supplier_idx;
      ALTER INDEX ordenes_licitacion_idx RENAME TO purchase_orders_tender_idx;
      ALTER INDEX ordenes_creacion_idx RENAME TO purchase_orders_created_idx;

      ALTER TABLE compradores RENAME TO buyers;
      ALTER TABLE buyers RENAME COLUMN codigo TO code;
      ALTER TABLE buyers RENAME COLUMN nombre TO name;
      ALTER TABLE buyers RENAME COLUMN actualizado TO updated_at;
      ALTER INDEX compradores_pkey RENAME TO buyers_pkey;
    `,
  },
];

const MIGRATIONS_LOCK = 72_104_001; // pg_advisory_xact_lock: keeps two instances from migrating at once

export async function migrate(pool: pg.Pool, log: (m: string) => void = console.log) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATIONS_LOCK]);
    // Databases created before the English rename keep their bookkeeping table: rename it in place
    await c.query(`DO $$ BEGIN
      IF to_regclass('schema_migraciones') IS NOT NULL AND to_regclass('schema_migrations') IS NULL THEN
        ALTER TABLE schema_migraciones RENAME TO schema_migrations;
        ALTER TABLE schema_migrations RENAME COLUMN nombre TO name;
        ALTER TABLE schema_migrations RENAME COLUMN aplicada TO applied_at;
        ALTER INDEX schema_migraciones_pkey RENAME TO schema_migrations_pkey;
      END IF;
    END $$`);
    await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const { rows } = await c.query<{ version: number }>('SELECT version FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.version));
    for (const m of MIGRATIONS) {
      if (applied.has(m.version)) continue;
      await c.query(m.sql);
      await c.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [m.version, m.name]);
      log(`[db] migration ${m.version} applied: ${m.name}`);
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export function createPool(url: string) {
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    application_name: 'mp-api',
  });
  // An error on an idle connection must not bring the process down
  pool.on('error', (e) => console.error(`[db] ${e.message}`));
  return pool;
}

// ─── Utilities ──────────────────────────────────────────────────────

/** API dates ('2024-05-10T15:00:00'); anything else is stored as null. */
const sqlDate = (f?: string | null) => (f && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(f) ? f : null);
const num = (n?: number | null) => (typeof n === 'number' && Number.isFinite(n) ? n : null);
const BATCH = 1_000;

/** Splits into batches without repeated codes (ON CONFLICT cannot touch the same row twice). */
function batches<T extends { code: string }>(items: T[]) {
  const unique = [...new Map(items.map((i) => [i.code, i])).values()];
  const r: T[][] = [];
  for (let i = 0; i < unique.length; i += BATCH) r.push(unique.slice(i, i + BATCH));
  return r;
}

// ─── Postgres repository ────────────────────────────────────────────

export class PgRepository implements Repository {
  constructor(private readonly pool: pg.Pool) {}

  async saveTenders(items: Tender[]) {
    const rows = items
      .filter((t) => t?.CodigoExterno && t.Nombre != null)
      .map((t) => ({ code: t.CodigoExterno, name: t.Nombre, status_code: t.CodigoEstado, closing_date: sqlDate(t.FechaCierre) }));
    for (const batch of batches(rows)) {
      // Lists carry basic data: they do not touch the stored detail
      await this.pool.query(
        `INSERT INTO tenders (code, name, status_code, closing_date)
         SELECT code, name, status_code, closing_date
         FROM jsonb_to_recordset($1::jsonb) AS x(code text, name text, status_code int, closing_date timestamp)
         ON CONFLICT (code) DO UPDATE SET
           name = EXCLUDED.name,
           status_code = EXCLUDED.status_code,
           closing_date = COALESCE(EXCLUDED.closing_date, tenders.closing_date),
           updated_at = now()`,
        [JSON.stringify(batch)],
      );
    }
  }

  async saveTenderDetail(t: Tender) {
    await this.pool.query(
      `INSERT INTO tenders (code, name, status_code, closing_date, buyer_code, buyer_name,
                            estimated_amount, detail, detail_updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
       ON CONFLICT (code) DO UPDATE SET
         name = EXCLUDED.name, status_code = EXCLUDED.status_code,
         closing_date = COALESCE(EXCLUDED.closing_date, tenders.closing_date),
         buyer_code = EXCLUDED.buyer_code, buyer_name = EXCLUDED.buyer_name,
         estimated_amount = EXCLUDED.estimated_amount, detail = EXCLUDED.detail,
         detail_updated_at = now(), updated_at = now()`,
      [
        t.CodigoExterno,
        t.Nombre,
        t.CodigoEstado,
        sqlDate(t.FechaCierre ?? t.Fechas?.FechaCierre),
        t.Comprador?.CodigoOrganismo ?? null,
        t.Comprador?.NombreOrganismo ?? null,
        num(t.MontoEstimado),
        JSON.stringify(t),
      ],
    );
  }

  async tenderDetail(code: string) {
    const { rows } = await this.pool.query<{ detail: Tender; detail_updated_at: Date }>(
      'SELECT detail, detail_updated_at FROM tenders WHERE code = $1 AND detail IS NOT NULL',
      [code],
    );
    return rows[0] ? { value: rows[0].detail, updatedAt: rows[0].detail_updated_at } : null;
  }

  async savePurchaseOrders(items: PurchaseOrder[]) {
    const rows = items
      .filter((o) => o?.Codigo && o.Nombre != null)
      .map((o) => ({ code: o.Codigo, name: o.Nombre, status_code: o.CodigoEstado }));
    for (const batch of batches(rows)) {
      await this.pool.query(
        `INSERT INTO purchase_orders (code, name, status_code)
         SELECT code, name, status_code
         FROM jsonb_to_recordset($1::jsonb) AS x(code text, name text, status_code int)
         ON CONFLICT (code) DO UPDATE SET
           name = EXCLUDED.name, status_code = EXCLUDED.status_code, updated_at = now()`,
        [JSON.stringify(batch)],
      );
    }
  }

  async savePurchaseOrderDetail(o: PurchaseOrder) {
    await this.pool.query(
      `INSERT INTO purchase_orders (code, name, status_code, tender_code, buyer_code, buyer_name,
                                    supplier_code, supplier_name, total, currency, created_date, detail, detail_updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
       ON CONFLICT (code) DO UPDATE SET
         name = EXCLUDED.name, status_code = EXCLUDED.status_code,
         tender_code = EXCLUDED.tender_code, buyer_code = EXCLUDED.buyer_code,
         buyer_name = EXCLUDED.buyer_name, supplier_code = EXCLUDED.supplier_code,
         supplier_name = EXCLUDED.supplier_name, total = EXCLUDED.total, currency = EXCLUDED.currency,
         created_date = EXCLUDED.created_date, detail = EXCLUDED.detail,
         detail_updated_at = now(), updated_at = now()`,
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
        sqlDate(o.Fechas?.FechaCreacion),
        JSON.stringify(o),
      ],
    );
  }

  async purchaseOrderDetail(code: string) {
    const { rows } = await this.pool.query<{ detail: PurchaseOrder; detail_updated_at: Date }>(
      'SELECT detail, detail_updated_at FROM purchase_orders WHERE code = $1 AND detail IS NOT NULL',
      [code],
    );
    return rows[0] ? { value: rows[0].detail, updatedAt: rows[0].detail_updated_at } : null;
  }

  async saveBuyers(items: Company[]) {
    const rows = items
      .filter((c) => c?.CodigoEmpresa && c.NombreEmpresa != null)
      .map((c) => ({ code: c.CodigoEmpresa, name: c.NombreEmpresa }));
    for (const batch of batches(rows)) {
      await this.pool.query(
        `INSERT INTO buyers (code, name)
         SELECT code, name FROM jsonb_to_recordset($1::jsonb) AS x(code text, name text)
         ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, updated_at = now()`,
        [JSON.stringify(batch)],
      );
    }
  }

  /**
   * Deletes in batches: each DELETE is short (does not hit statement_timeout or lock for long),
   * so the purge makes progress even if the table has millions of expired rows.
   */
  async purgeOld(days: number, batch = 5_000) {
    let deleted = 0;
    for (const table of ['tenders', 'purchase_orders', 'buyers']) {
      for (;;) {
        const r = await this.pool.query(
          `DELETE FROM ${table} WHERE ctid IN (
             SELECT ctid FROM ${table} WHERE updated_at < now() - make_interval(days => $1) LIMIT $2)`,
          [days, batch],
        );
        deleted += r.rowCount ?? 0;
        if ((r.rowCount ?? 0) < batch) break;
      }
    }
    return deleted;
  }

  async available() {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async close() {
    await this.pool.end();
  }
}
