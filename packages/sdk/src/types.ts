/**
 * Types for the Mercado Público API responses.
 *
 * The API publishes no formal schema: these types reflect the observed fields, whose
 * names (in Spanish) are kept exactly as the API sends them.
 * Any optional field (`?`) may be missing or `null`, especially in date/status
 * searches, which return only basic information.
 * Dates arrive as ISO text without a time zone (continental Chile time).
 */

export interface ListResponse<T> {
  Cantidad: number;
  FechaCreacion: string;
  Version: string;
  Listado: T[];
}

// ─── Tenders ──────────────────────────────────────────────────────

export interface Buyer {
  CodigoOrganismo?: string;
  NombreOrganismo?: string;
  RutUnidad?: string;
  CodigoUnidad?: string;
  NombreUnidad?: string;
  DireccionUnidad?: string;
  ComunaUnidad?: string;
  RegionUnidad?: string;
  RutUsuario?: string;
  CodigoUsuario?: string;
  NombreUsuario?: string;
  CargoUsuario?: string;
  // In purchase orders the buyer carries some fields under other names
  Actividad?: string;
  NombreContacto?: string;
  CargoContacto?: string;
  FonoContacto?: string;
  MailContacto?: string;
  Pais?: string;
}

export interface TenderDates {
  FechaCreacion?: string | null;
  FechaCierre?: string | null;
  FechaInicio?: string | null;
  FechaFinal?: string | null;
  FechaPubRespuestas?: string | null;
  FechaActoAperturaTecnica?: string | null;
  FechaActoAperturaEconomica?: string | null;
  FechaPublicacion?: string | null;
  FechaAdjudicacion?: string | null;
  FechaEstimadaAdjudicacion?: string | null;
  FechaSoporteFisico?: string | null;
  FechaTiempoEvaluacion?: string | null;
  FechaEstimadaFirma?: string | null;
  FechasUsuario?: string | null;
  FechaVisitaTerreno?: string | null;
  FechaEntregaAntecedentes?: string | null;
}

export interface ItemAward {
  RutProveedor?: string;
  NombreProveedor?: string;
  Cantidad?: number;
  MontoUnitario?: number;
}

export interface TenderItem {
  Correlativo?: number;
  CodigoProducto?: number;
  CodigoCategoria?: string;
  Categoria?: string;
  NombreProducto?: string;
  Descripcion?: string;
  UnidadMedida?: string;
  Cantidad?: number;
  Adjudicacion?: ItemAward | null;
}

export interface TenderAward {
  Tipo?: number;
  Fecha?: string | null;
  Numero?: string;
  NumeroOferentes?: number;
  UrlActa?: string;
}

export interface Tender {
  CodigoExterno: string;
  Nombre: string;
  CodigoEstado: number;
  FechaCierre?: string | null;
  // ── Fields present only in the lookup by code (detail) ──
  Descripcion?: string;
  Estado?: string;
  Comprador?: Buyer;
  DiasCierreLicitacion?: string;
  Informada?: number;
  CodigoTipo?: number;
  Tipo?: string;
  TipoConvocatoria?: string;
  Moneda?: string;
  Etapas?: number;
  EstadoEtapas?: string;
  TomaRazon?: string;
  EstadoPublicidadOfertas?: number;
  JustificacionPublicidad?: string;
  Contrato?: string;
  Obras?: string;
  CantidadReclamos?: number;
  Fechas?: TenderDates;
  UnidadTiempoEvaluacion?: number;
  DireccionVisita?: string;
  DireccionEntrega?: string;
  Estimacion?: number;
  FuenteFinanciamiento?: string;
  VisibilidadMonto?: number;
  MontoEstimado?: number | null;
  Tiempo?: string | null;
  UnidadTiempo?: string;
  Modalidad?: number;
  TipoPago?: string;
  NombreResponsablePago?: string;
  EmailResponsablePago?: string;
  NombreResponsableContrato?: string;
  EmailResponsableContrato?: string;
  FonoResponsableContrato?: string;
  ProhibicionContratacion?: string;
  SubContratacion?: string;
  UnidadTiempoDuracionContrato?: number;
  TiempoDuracionContrato?: string;
  TipoDuracionContrato?: string;
  JustificacionMontoEstimado?: string;
  ObservacionContract?: string | null;
  ExtensionPlazo?: number;
  EsBaseTipo?: number;
  UnidadTiempoContratoLicitacion?: string;
  ValorTiempoRenovacion?: string;
  PeriodoTiempoRenovacion?: string;
  EsRenovable?: number;
  Adjudicacion?: TenderAward | null;
  Items?: { Cantidad: number; Listado: TenderItem[] };
}

// ─── Purchase orders ──────────────────────────────────────────────

export interface PurchaseOrderDates {
  FechaCreacion?: string | null;
  FechaEnvio?: string | null;
  FechaAceptacion?: string | null;
  FechaCancelacion?: string | null;
  FechaUltimaModificacion?: string | null;
}

export interface Supplier {
  Codigo?: string;
  Nombre?: string;
  Actividad?: string;
  CodigoSucursal?: string;
  NombreSucursal?: string;
  RutSucursal?: string;
  Direccion?: string;
  Comuna?: string;
  Region?: string;
  Pais?: string;
  NombreContacto?: string;
  CargoContacto?: string;
  FonoContacto?: string;
  MailContacto?: string;
}

export interface PurchaseOrderItem {
  Correlativo?: number;
  CodigoCategoria?: number;
  Categoria?: string;
  CodigoProducto?: number;
  Producto?: string;
  EspecificacionComprador?: string;
  EspecificacionProveedor?: string;
  Cantidad?: number;
  Unidad?: string;
  Moneda?: string;
  PrecioNeto?: number;
  TotalCargos?: number;
  TotalDescuentos?: number;
  TotalImpuestos?: number;
  Total?: number;
}

export interface PurchaseOrder {
  Codigo: string;
  Nombre: string;
  CodigoEstado: number;
  // ── Fields present only in the lookup by code (detail) ──
  Estado?: string;
  CodigoLicitacion?: string;
  Descripcion?: string;
  CodigoTipo?: number;
  Tipo?: string;
  TipoMoneda?: string;
  CodigoEstadoProveedor?: number;
  EstadoProveedor?: string;
  Fechas?: PurchaseOrderDates;
  TieneItems?: number;
  PromedioCalificacion?: number;
  CantidadEvaluacion?: number;
  Descuentos?: number;
  Cargos?: number;
  TotalNetoOC?: number;
  PorcentajeIva?: number;
  Impuestos?: number;
  Total?: number;
  Financiamiento?: string;
  Pais?: string;
  TipoDespacho?: string;
  FormaPago?: string;
  Comprador?: Buyer;
  Proveedor?: Supplier;
  Items?: { Cantidad: number; Listado: PurchaseOrderItem[] };
}

// ─── Companies ────────────────────────────────────────────────────

export interface Company {
  CodigoEmpresa: string;
  NombreEmpresa: string;
}

export interface CompaniesResponse {
  Cantidad: number;
  FechaCreacion: string;
  listaEmpresas: Company[];
}

// ─── Query parameters ─────────────────────────────────────────────

/** Date accepted by the SDK: Date, 'YYYY-MM-DD' or 'ddmmyyyy'. */
export type DateInput = Date | string;

export interface ListFilters<S extends string> {
  /** Day to query. If omitted, the API returns the current day. */
  date?: DateInput;
  status?: S;
  /** Buying organization code (see `listBuyers`). Used together with `date`. */
  buyerCode?: string | number;
  /** Supplier code (see `findSupplier`). Used together with `date`. */
  supplierCode?: string | number;
}
