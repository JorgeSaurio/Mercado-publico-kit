import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Licitacion, OrdenCompra } from '@mp/sdk';
import { RepositorioPg, crearPool, migrar } from '../src/db.js';

// Se ejecuta solo con un Postgres de pruebas (se borran sus tablas):
// TEST_DATABASE_URL=postgres://postgres:test@localhost:5432/mp_test
const URL_DB = process.env.TEST_DATABASE_URL;

describe.skipIf(!URL_DB)('Postgres (integración)', () => {
  const pool = URL_DB ? crearPool(URL_DB) : undefined!;
  const repo = new RepositorioPg(pool);
  const silencio = () => undefined;

  beforeAll(async () => {
    await pool.query('DROP TABLE IF EXISTS licitaciones, ordenes_compra, compradores, schema_migraciones');
    await migrar(pool, silencio);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('las migraciones son idempotentes y seguras en paralelo', async () => {
    await Promise.all([migrar(pool, silencio), migrar(pool, silencio), migrar(pool, silencio)]);
    const { rows } = await pool.query('SELECT version FROM schema_migraciones');
    expect(rows).toEqual([{ version: 1 }]);
  });

  it('guarda listas (con códigos repetidos) sin pisar el detalle', async () => {
    const detalle: Licitacion = {
      CodigoExterno: '1-1-L126',
      Nombre: 'Compra de insumos',
      CodigoEstado: 5,
      FechaCierre: '2026-12-20T15:00:00',
      Comprador: { CodigoOrganismo: '7248', NombreOrganismo: 'Municipalidad' },
      MontoEstimado: 1_500_000,
    };
    await repo.guardarLicitacionDetalle(detalle);
    await repo.guardarLicitaciones([
      { CodigoExterno: '1-1-L126', Nombre: 'Compra de insumos (rev)', CodigoEstado: 6, FechaCierre: null },
      { CodigoExterno: '2-2-L126', Nombre: 'Otra', CodigoEstado: 5, FechaCierre: 'fecha rara' },
      { CodigoExterno: '2-2-L126', Nombre: 'Otra repetida', CodigoEstado: 5 },
    ]);

    const { rows } = await pool.query(
      'SELECT codigo, nombre, codigo_estado, fecha_cierre, codigo_organismo, monto_estimado FROM licitaciones ORDER BY codigo',
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ nombre: 'Compra de insumos (rev)', codigo_estado: 6, codigo_organismo: '7248', monto_estimado: '1500000' });
    expect(rows[0].fecha_cierre).not.toBeNull(); // la lista sin fecha no borra la conocida
    expect(rows[1]).toMatchObject({ nombre: 'Otra repetida', fecha_cierre: null });

    const g = await repo.licitacionDetalle('1-1-L126');
    expect(g?.valor.Comprador?.NombreOrganismo).toBe('Municipalidad');
    expect(g?.actualizado).toBeInstanceOf(Date);
    expect(await repo.licitacionDetalle('2-2-L126')).toBeNull();
  });

  it('guarda órdenes de compra y compradores', async () => {
    const oc: OrdenCompra = {
      Codigo: '2097-241-SE26',
      Nombre: 'Servicio de aseo',
      CodigoEstado: 6,
      Total: 990_000,
      TipoMoneda: 'CLP',
      Fechas: { FechaCreacion: '2026-12-01T10:30:00' },
      Comprador: { CodigoOrganismo: '7248' },
      Proveedor: { Codigo: '17793', Nombre: 'Aseo SpA' },
    };
    await repo.guardarOrdenes([{ Codigo: oc.Codigo, Nombre: oc.Nombre, CodigoEstado: 4 }]);
    await repo.guardarOrdenDetalle(oc);
    expect((await repo.ordenDetalle(oc.Codigo))?.valor.Total).toBe(990_000);
    const { rows } = await pool.query('SELECT codigo_proveedor, total, codigo_estado FROM ordenes_compra');
    expect(rows).toEqual([{ codigo_proveedor: '17793', total: '990000', codigo_estado: 6 }]);

    await repo.guardarCompradores([
      { CodigoEmpresa: '7248', NombreEmpresa: 'Municipalidad A' },
      { CodigoEmpresa: '7248', NombreEmpresa: 'Municipalidad A (nuevo nombre)' },
    ]);
    const c = await pool.query('SELECT nombre FROM compradores');
    expect(c.rows).toEqual([{ nombre: 'Municipalidad A (nuevo nombre)' }]);
    expect(await repo.disponible()).toBe(true);
  });

  it('purga lo que superó el plazo de retención', async () => {
    await repo.guardarLicitaciones([{ CodigoExterno: 'VIEJA-1', Nombre: 'Vieja', CodigoEstado: 8 }]);
    await pool.query("UPDATE licitaciones SET actualizado = now() - interval '800 days' WHERE codigo = 'VIEJA-1'");
    expect(await repo.purgarAntiguos(730)).toBe(1);
    const { rows } = await pool.query("SELECT 1 FROM licitaciones WHERE codigo = 'VIEJA-1'");
    expect(rows).toHaveLength(0);

    // por lotes: 23 vencidas con lotes de 5 → se borran todas, sin tocar las vigentes
    const viejas = Array.from({ length: 23 }, (_, i) => ({ CodigoExterno: `V-${i}`, Nombre: 'v', CodigoEstado: 8 }));
    await repo.guardarLicitaciones(viejas);
    await pool.query("UPDATE licitaciones SET actualizado = now() - interval '800 days' WHERE codigo LIKE 'V-%'");
    const vigentes = (await pool.query('SELECT count(*)::int AS n FROM licitaciones')).rows[0].n - 23;
    expect(await repo.purgarAntiguos(730, 5)).toBe(23);
    expect((await pool.query('SELECT count(*)::int AS n FROM licitaciones')).rows[0].n).toBe(vigentes);
  });

  it('inserta listas grandes por lotes', async () => {
    const muchas = Array.from({ length: 2_500 }, (_, i) => ({ CodigoExterno: `L-${i}`, Nombre: `Lic ${i}`, CodigoEstado: 5 }));
    await repo.guardarLicitaciones(muchas);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM licitaciones WHERE codigo LIKE 'L-%'");
    expect(rows[0].n).toBe(2_500);
  });
});
