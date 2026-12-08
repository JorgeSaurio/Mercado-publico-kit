import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PurchaseOrder, Tender } from '@mp/sdk';
import { MIGRATIONS, PgRepository, createPool, migrate } from '../src/db.js';

// Runs only against a test Postgres (its tables are dropped):
// TEST_DATABASE_URL=postgres://postgres:test@localhost:5432/mp_test
const DB_URL = process.env.TEST_DATABASE_URL;

describe.skipIf(!DB_URL)('Postgres (integration)', () => {
  const pool = DB_URL ? createPool(DB_URL) : undefined!;
  const repo = new PgRepository(pool);
  const silent = () => undefined;

  beforeAll(async () => {
    await pool.query(
      'DROP TABLE IF EXISTS licitaciones, ordenes_compra, compradores, schema_migraciones, tenders, purchase_orders, buyers, schema_migrations',
    );
    // A database created before the English rename: Spanish bookkeeping table with migration 1 applied
    await pool.query(`CREATE TABLE schema_migraciones (
      version integer PRIMARY KEY, nombre text NOT NULL, aplicada timestamptz NOT NULL DEFAULT now())`);
    await pool.query(MIGRATIONS[0]!.sql);
    await pool.query("INSERT INTO schema_migraciones (version, nombre) VALUES (1, 'historico inicial')");
    await pool.query("INSERT INTO licitaciones (codigo, nombre, codigo_estado) VALUES ('OLD-1', 'Antigua', 5)");
    await migrate(pool, silent);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('upgrades an existing database to the English names keeping its data', async () => {
    const { rows } = await pool.query("SELECT code, name, status_code FROM tenders WHERE code = 'OLD-1'");
    expect(rows).toEqual([{ code: 'OLD-1', name: 'Antigua', status_code: 5 }]);
    const old = await pool.query("SELECT to_regclass('licitaciones') AS t, to_regclass('schema_migraciones') AS m");
    expect(old.rows[0]).toEqual({ t: null, m: null });
    await pool.query("DELETE FROM tenders WHERE code = 'OLD-1'");
  });

  it('migrations are idempotent and safe in parallel', async () => {
    await Promise.all([migrate(pool, silent), migrate(pool, silent), migrate(pool, silent)]);
    const { rows } = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
    expect(rows).toEqual([{ version: 1 }, { version: 2 }]);
  });

  it('stores lists (with repeated codes) without overwriting the detail', async () => {
    const detail: Tender = {
      CodigoExterno: '1-1-L126',
      Nombre: 'Compra de insumos',
      CodigoEstado: 5,
      FechaCierre: '2026-12-20T15:00:00',
      Comprador: { CodigoOrganismo: '7248', NombreOrganismo: 'Municipalidad' },
      MontoEstimado: 1_500_000,
    };
    await repo.saveTenderDetail(detail);
    await repo.saveTenders([
      { CodigoExterno: '1-1-L126', Nombre: 'Compra de insumos (rev)', CodigoEstado: 6, FechaCierre: null },
      { CodigoExterno: '2-2-L126', Nombre: 'Otra', CodigoEstado: 5, FechaCierre: 'odd date' },
      { CodigoExterno: '2-2-L126', Nombre: 'Otra repetida', CodigoEstado: 5 },
    ]);

    const { rows } = await pool.query('SELECT code, name, status_code, closing_date, buyer_code, estimated_amount FROM tenders ORDER BY code');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ name: 'Compra de insumos (rev)', status_code: 6, buyer_code: '7248', estimated_amount: '1500000' });
    expect(rows[0].closing_date).not.toBeNull(); // a list without a date does not erase the known one
    expect(rows[1]).toMatchObject({ name: 'Otra repetida', closing_date: null });

    const s = await repo.tenderDetail('1-1-L126');
    expect(s?.value.Comprador?.NombreOrganismo).toBe('Municipalidad');
    expect(s?.updatedAt).toBeInstanceOf(Date);
    expect(await repo.tenderDetail('2-2-L126')).toBeNull();
  });

  it('stores purchase orders and buyers', async () => {
    const po: PurchaseOrder = {
      Codigo: '2097-241-SE26',
      Nombre: 'Servicio de aseo',
      CodigoEstado: 6,
      Total: 990_000,
      TipoMoneda: 'CLP',
      Fechas: { FechaCreacion: '2026-12-01T10:30:00' },
      Comprador: { CodigoOrganismo: '7248' },
      Proveedor: { Codigo: '17793', Nombre: 'Aseo SpA' },
    };
    await repo.savePurchaseOrders([{ Codigo: po.Codigo, Nombre: po.Nombre, CodigoEstado: 4 }]);
    await repo.savePurchaseOrderDetail(po);
    expect((await repo.purchaseOrderDetail(po.Codigo))?.value.Total).toBe(990_000);
    const { rows } = await pool.query('SELECT supplier_code, total, status_code FROM purchase_orders');
    expect(rows).toEqual([{ supplier_code: '17793', total: '990000', status_code: 6 }]);

    await repo.saveBuyers([
      { CodigoEmpresa: '7248', NombreEmpresa: 'Municipalidad A' },
      { CodigoEmpresa: '7248', NombreEmpresa: 'Municipalidad A (new name)' },
    ]);
    const c = await pool.query('SELECT name FROM buyers');
    expect(c.rows).toEqual([{ name: 'Municipalidad A (new name)' }]);
    expect(await repo.available()).toBe(true);
  });

  it('purges what exceeded the retention period', async () => {
    await repo.saveTenders([{ CodigoExterno: 'OLD-2', Nombre: 'Old', CodigoEstado: 8 }]);
    await pool.query("UPDATE tenders SET updated_at = now() - interval '800 days' WHERE code = 'OLD-2'");
    expect(await repo.purgeOld(730)).toBe(1);
    const { rows } = await pool.query("SELECT 1 FROM tenders WHERE code = 'OLD-2'");
    expect(rows).toHaveLength(0);

    // in batches: 23 expired with batches of 5 → all deleted, without touching current ones
    const expired = Array.from({ length: 23 }, (_, i) => ({ CodigoExterno: `V-${i}`, Nombre: 'v', CodigoEstado: 8 }));
    await repo.saveTenders(expired);
    await pool.query("UPDATE tenders SET updated_at = now() - interval '800 days' WHERE code LIKE 'V-%'");
    const current = (await pool.query('SELECT count(*)::int AS n FROM tenders')).rows[0].n - 23;
    expect(await repo.purgeOld(730, 5)).toBe(23);
    expect((await pool.query('SELECT count(*)::int AS n FROM tenders')).rows[0].n).toBe(current);
  });

  it('inserts large lists in batches', async () => {
    const many = Array.from({ length: 2_500 }, (_, i) => ({ CodigoExterno: `L-${i}`, Nombre: `Tender ${i}`, CodigoEstado: 5 }));
    await repo.saveTenders(many);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM tenders WHERE code LIKE 'L-%'");
    expect(rows[0].n).toBe(2_500);
  });
});
