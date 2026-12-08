import {
  MercadoPublicoError,
  cleanRut,
  isValidRut,
  todayInChile,
  type Company,
  type ListFilters,
  type ListResponse,
  type PurchaseOrder,
  type PurchaseOrderStatus,
  type Tender,
  type TenderStatus,
} from '@mp/sdk';
import type { DataSource } from './source.js';

/**
 * SAMPLE (fictitious) DATA source with the same shape as the real API.
 * Lets you develop the web/app without a ticket or connection. Enable it with MP_MOCK=true.
 * Organization and place names are real Chilean names; everything else is made up.
 */

// Deterministic pseudo-random generator so the data does not change between restarts
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const BUYERS: Company[] = [
  ['7248', 'Municipalidad de Valparaíso'],
  ['6945', 'Dirección de Compras y Contratación Pública'],
  ['7312', 'Hospital Regional de Concepción'],
  ['6901', 'Ministerio de Obras Públicas - Dirección de Vialidad'],
  ['7005', 'Servicio de Salud Metropolitano Sur'],
  ['7120', 'Municipalidad de Temuco'],
  ['7433', 'Universidad de Ejemplo del Norte'],
  ['6988', 'Junta Nacional de Jardines Infantiles'],
  ['7501', 'Gobierno Regional de Antofagasta'],
  ['7055', 'Carabineros de Chile - Dirección de Logística'],
  ['7199', 'Municipalidad de Puerto Montt'],
  ['7266', 'Servicio Nacional de Menores'],
].map(([CodigoEmpresa, NombreEmpresa]) => ({ CodigoEmpresa, NombreEmpresa }));

const SUPPLIERS = [
  { Codigo: '17793', Nombre: 'Comercial Andes SpA', Rut: '76.543.210-3' },
  { Codigo: '20411', Nombre: 'Servicios Integrales Pacífico Ltda.', Rut: '77.111.222-6' },
  { Codigo: '31877', Nombre: 'Tecnología Austral S.A.', Rut: '96.555.444-0' },
  { Codigo: '45012', Nombre: 'Constructora Cordillera SpA', Rut: '78.900.123-5' },
  { Codigo: '52230', Nombre: 'Insumos Médicos del Sur Ltda.', Rut: '76.222.333-3' },
];

const SECTORS = [
  ['Purchase of medical supplies', 'Medical equipment and supplies', 'Nitrile gloves'],
  ['Cleaning and maintenance service', 'Cleaning services', 'Industrial cleaning service'],
  ['Purchase of laptops', 'Computer equipment', '14-inch notebook'],
  ['Sidewalk repair', 'Civil works', 'Ready-mix concrete'],
  ['Meals for nursery schools', 'Food', 'Daily rations'],
  ['Vehicle rental', 'Transport', '4x4 pickup truck'],
  ['Management software licenses', 'Software', 'Annual license'],
  ['School furniture', 'Furniture', 'School chair'],
  ['Security service', 'Surveillance services', '12-hour security guard'],
  ['Office supplies', 'Office items', 'Ream of letter paper'],
];

const TENDER_STATES: Array<[number, string]> = [
  [5, 'Published'], [6, 'Closed'], [7, 'Void'], [8, 'Awarded'], [18, 'Revoked'], [19, 'Suspended'],
];
const ORDER_STATES: Array<[number, string]> = [
  [4, 'Sent to supplier'], [6, 'Accepted'], [9, 'Cancelled'], [12, 'Received'], [13, 'Pending receipt'],
];
const TYPES = ['L1', 'LE', 'LP', 'LQ', 'LR'];

const iso = (d: Date) => d.toISOString().slice(0, 19);
const addDays = (base: Date, days: number, hours = 15) => {
  const d = new Date(base);
  d.setUTCDate(d.getUTCDate() + days);
  d.setUTCHours(hours, 0, 0, 0);
  return d;
};

function generateTenders(): Tender[] {
  const r = rng(42);
  const today = new Date(`${todayInChile()}T12:00:00Z`);
  return Array.from({ length: 140 }, (_, i) => {
    const buyer = BUYERS[Math.floor(r() * BUYERS.length)];
    const [name, category, product] = SECTORS[Math.floor(r() * SECTORS.length)];
    const type = TYPES[Math.floor(r() * TYPES.length)];
    // ~45 % published (active), the rest in other states
    const [statusCode, status] = r() < 0.45 ? TENDER_STATES[0] : TENDER_STATES[1 + Math.floor(r() * 5)];
    const published = addDays(today, -Math.floor(r() * 25), 9);
    const closing = statusCode === 5 ? addDays(today, 1 + Math.floor(r() * 20)) : addDays(published, 10);
    const amount = Math.round((2 + r() * 400) * 1_000_000);
    const code = `${buyer.CodigoEmpresa.slice(0, 4)}-${100 + i}-${type}${String(25 + Math.floor(r() * 2))}`;
    const quantity = 1 + Math.floor(r() * 500);
    const awarded = statusCode === 8;
    const supplier = SUPPLIERS[Math.floor(r() * SUPPLIERS.length)];
    return {
      CodigoExterno: code,
      Nombre: `${name} – ${buyer.NombreEmpresa}`,
      CodigoEstado: statusCode,
      FechaCierre: iso(closing),
      Estado: status,
      Descripcion: `${name} for ${buyer.NombreEmpresa}. Sample data generated locally (not a real tender).`,
      Comprador: {
        CodigoOrganismo: buyer.CodigoEmpresa,
        NombreOrganismo: buyer.NombreEmpresa,
        RutUnidad: '61.000.000-0',
        CodigoUnidad: `${buyer.CodigoEmpresa}1`,
        NombreUnidad: 'Procurement Unit',
        ComunaUnidad: ['Valparaíso', 'Santiago', 'Concepción', 'Temuco', 'Antofagasta', 'Puerto Montt'][Math.floor(r() * 6)],
        RegionUnidad: ['Región de Valparaíso', 'Región Metropolitana de Santiago', 'Región del Biobío', 'Región de La Araucanía', 'Región de Antofagasta', 'Región de Los Lagos'][Math.floor(r() * 6)],
        NombreUsuario: 'Procurement officer',
      },
      DiasCierreLicitacion: String(Math.max(0, Math.round((closing.getTime() - today.getTime()) / 86_400_000))),
      CodigoTipo: 1,
      Tipo: type,
      TipoConvocatoria: '1',
      Moneda: 'CLP',
      Etapas: 1 + Math.floor(r() * 2),
      CantidadReclamos: Math.floor(r() * 3),
      Fechas: {
        FechaCreacion: iso(addDays(published, -2, 10)),
        FechaPublicacion: iso(published),
        FechaCierre: iso(closing),
        FechaInicio: iso(published),
        FechaFinal: iso(addDays(closing, -3)),
        FechaPubRespuestas: iso(addDays(closing, -2)),
        FechaActoAperturaTecnica: iso(addDays(closing, 0, 16)),
        FechaActoAperturaEconomica: iso(addDays(closing, 0, 16)),
        FechaEstimadaAdjudicacion: iso(addDays(closing, 15)),
        FechaAdjudicacion: awarded ? iso(addDays(closing, 12)) : null,
      },
      MontoEstimado: r() < 0.7 ? amount : null,
      VisibilidadMonto: 1,
      Modalidad: 1,
      TipoPago: '2',
      NombreResponsableContrato: 'Contract manager',
      TiempoDuracionContrato: String(1 + Math.floor(r() * 24)),
      Adjudicacion: awarded
        ? { Tipo: 1, Fecha: iso(addDays(closing, 12)), Numero: `RES-${1000 + i}`, NumeroOferentes: 1 + Math.floor(r() * 8), UrlActa: '' }
        : null,
      Items: {
        Cantidad: 1,
        Listado: [
          {
            Correlativo: 1,
            CodigoProducto: 42000000 + i,
            CodigoCategoria: String(42000000 + Math.floor(r() * 99999)),
            Categoria: category,
            NombreProducto: product,
            Descripcion: `${product} per technical specifications`,
            UnidadMedida: 'Unit',
            Cantidad: quantity,
            Adjudicacion: awarded
              ? { RutProveedor: supplier.Rut, NombreProveedor: supplier.Nombre, Cantidad: quantity, MontoUnitario: Math.round(amount / quantity) }
              : null,
          },
        ],
      },
    } satisfies Tender;
  });
}

function generatePurchaseOrders(tenders: Tender[]): PurchaseOrder[] {
  const r = rng(7);
  const today = new Date(`${todayInChile()}T12:00:00Z`);
  return Array.from({ length: 160 }, (_, i) => {
    const buyer = BUYERS[Math.floor(r() * BUYERS.length)];
    const supplier = SUPPLIERS[Math.floor(r() * SUPPLIERS.length)];
    const [name, category, product] = SECTORS[Math.floor(r() * SECTORS.length)];
    const [statusCode, status] = ORDER_STATES[Math.floor(r() * ORDER_STATES.length)];
    const created = addDays(today, -Math.floor(r() * 10), 8 + Math.floor(r() * 9));
    const quantity = 1 + Math.floor(r() * 200);
    const price = Math.round(5_000 + r() * 400_000);
    const net = quantity * price;
    const vat = Math.round(net * 0.19);
    const tender = r() < 0.5 ? tenders[Math.floor(r() * tenders.length)].CodigoExterno : undefined;
    return {
      Codigo: `${buyer.CodigoEmpresa}-${300 + i}-${['SE', 'CM', 'AG'][Math.floor(r() * 3)]}25`,
      Nombre: name,
      CodigoEstado: statusCode,
      Estado: status,
      CodigoLicitacion: tender,
      Descripcion: `${name}. Sample data (fictitious).`,
      Tipo: tender ? 'SE' : 'CM',
      TipoMoneda: 'CLP',
      EstadoProveedor: statusCode === 4 ? 'Pending' : 'Accepted',
      Fechas: {
        FechaCreacion: iso(created),
        FechaEnvio: iso(created),
        FechaAceptacion: statusCode !== 4 ? iso(addDays(created, 1, 11)) : null,
        FechaCancelacion: statusCode === 9 ? iso(addDays(created, 2, 11)) : null,
        FechaUltimaModificacion: iso(addDays(created, 2, 11)),
      },
      TieneItems: 1,
      TotalNetoOC: net,
      PorcentajeIva: 19,
      Impuestos: vat,
      Total: net + vat,
      Financiamiento: 'Institutional budget',
      Pais: 'CL',
      TipoDespacho: 'Delivery to shipping address',
      FormaPago: '30 days after confirmed receipt',
      Comprador: { CodigoOrganismo: buyer.CodigoEmpresa, NombreOrganismo: buyer.NombreEmpresa, NombreUnidad: 'Procurement Unit', RutUnidad: '61.000.000-0' },
      Proveedor: {
        Codigo: supplier.Codigo,
        Nombre: supplier.Nombre,
        RutSucursal: supplier.Rut,
        NombreSucursal: 'Head office',
        Comuna: 'Santiago',
        Region: 'Región Metropolitana de Santiago',
        NombreContacto: 'Sales contact',
      },
      Items: {
        Cantidad: 1,
        Listado: [
          {
            Correlativo: 1,
            Categoria: category,
            Producto: product,
            EspecificacionComprador: `${product} as required`,
            EspecificacionProveedor: `${product}, generic brand`,
            Cantidad: quantity,
            Unidad: 'Unit',
            Moneda: 'CLP',
            PrecioNeto: price,
            Total: net,
          },
        ],
      },
    } satisfies PurchaseOrder;
  });
}

const tenderSummary = ({ CodigoExterno, Nombre, CodigoEstado, FechaCierre }: Tender): Tender => ({
  CodigoExterno, Nombre, CodigoEstado, FechaCierre,
});
const orderSummary = ({ Codigo, Nombre, CodigoEstado }: PurchaseOrder): PurchaseOrder => ({ Codigo, Nombre, CodigoEstado });

const wrap = <T>(Listado: T[]): ListResponse<T> => ({
  Cantidad: Listado.length,
  FechaCreacion: new Date().toISOString(),
  Version: 'v1-mock',
  Listado,
});

const TENDER_STATUS_TO_CODE: Record<string, number> = { publicada: 5, cerrada: 6, desierta: 7, adjudicada: 8, revocada: 18, suspendida: 19 };
const ORDER_STATUS_TO_CODE: Record<string, number> = {
  enviadaproveedor: 4, aceptada: 6, cancelada: 9, recepcionconforme: 12, pendienterecepcion: 13,
};

export function createMockSource(): DataSource {
  const tenders = generateTenders();
  const orders = generatePurchaseOrders(tenders);
  let used = 0;
  const count = async <T>(v: T) => {
    used++;
    await new Promise((r) => setTimeout(r, 120)); // simulates latency
    return v;
  };

  return {
    getTender: (code) => count(tenders.find((t) => t.CodigoExterno === code) ?? null),
    activeTenders: () => count(wrap(tenders.filter((t) => t.CodigoEstado === 5).map(tenderSummary))),
    listTenders: (f: ListFilters<TenderStatus> = {}) => {
      let res = tenders;
      if (f.status === 'activas') res = res.filter((t) => t.CodigoEstado === 5);
      else if (f.status && f.status !== 'todos') res = res.filter((t) => t.CodigoEstado === TENDER_STATUS_TO_CODE[f.status!]);
      if (f.buyerCode) res = res.filter((t) => t.Comprador?.CodigoOrganismo === String(f.buyerCode));
      if (f.supplierCode) {
        const supplier = SUPPLIERS.find((p) => p.Codigo === String(f.supplierCode));
        res = res.filter((t) => t.Items?.Listado.some((it) => it.Adjudicacion?.RutProveedor === supplier?.Rut));
      }
      return count(wrap(res.map(tenderSummary)));
    },
    getPurchaseOrder: (code) => count(orders.find((o) => o.Codigo === code) ?? null),
    listPurchaseOrders: (f: ListFilters<PurchaseOrderStatus> = {}) => {
      let res = orders;
      if (f.status && f.status !== 'todos') res = res.filter((o) => o.CodigoEstado === ORDER_STATUS_TO_CODE[f.status!]);
      if (f.buyerCode) res = res.filter((o) => o.Comprador?.CodigoOrganismo === String(f.buyerCode));
      if (f.supplierCode) res = res.filter((o) => o.Proveedor?.Codigo === String(f.supplierCode));
      return count(wrap(res.map(orderSummary)));
    },
    findSupplier: async (rut) => {
      if (!isValidRut(rut)) throw new MercadoPublicoError('Invalid RUT', { status: 400 });
      const p = SUPPLIERS.find((x) => cleanRut(x.Rut) === cleanRut(rut));
      return count(p ? { CodigoEmpresa: p.Codigo, NombreEmpresa: p.Nombre } : null);
    },
    listBuyers: () => count(BUYERS),
    quotaStatus: () => ({ day: todayInChile(), used, limit: 10_000, remaining: 10_000 - used }),
  };
}
