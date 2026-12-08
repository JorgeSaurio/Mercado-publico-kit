import { PURCHASE_ORDER_STATUSES, TENDER_STATUSES } from '@mp/sdk';

const pagination = [
  { name: 'q', in: 'query', schema: { type: 'string' }, description: 'Text to search in code or name (accent-insensitive)' },
  { name: 'page', in: 'query', schema: { type: 'integer', default: 1, minimum: 1 } },
  { name: 'perPage', in: 'query', schema: { type: 'integer', default: 25, minimum: 1, maximum: 200 } },
];
const commonFilters = [
  { name: 'date', in: 'query', schema: { type: 'string', format: 'date' }, description: 'Day to query (YYYY-MM-DD). Default: today.' },
  { name: 'buyer', in: 'query', schema: { type: 'string' }, description: 'Buying organization code' },
  { name: 'supplier', in: 'query', schema: { type: 'string' }, description: 'Supplier code (see /suppliers/{rut})' },
];
const errors = {
  '400': { description: 'Invalid parameters' },
  '429': { description: 'Request limit or daily quota exhausted' },
  '502': { description: 'Mercado Público API error' },
};
const page = (item: string) => ({
  type: 'object',
  properties: {
    total: { type: 'integer' },
    page: { type: 'integer' },
    perPage: { type: 'integer' },
    items: { type: 'array', items: { $ref: `#/components/schemas/${item}` } },
    meta: { $ref: '#/components/schemas/Meta' },
  },
});

/** OpenAPI 3.1 specification of the backend (open it at https://editor.swagger.io or in Postman). */
export const openapi = {
  openapi: '3.1.0',
  info: {
    title: 'Mercado Público Kit – API',
    version: '2.0.0',
    description:
      "Secure layer over the official Mercado Público (ChileCompra) API. Hides the ticket, caches responses, controls the daily quota and returns paginated data. Records keep the official API's field names (in Spanish).",
  },
  servers: [{ url: '/api/v1' }],
  paths: {
    '/health': { get: { summary: 'Healthcheck', responses: { '200': { description: 'OK' } } } },
    '/status': { get: { summary: 'Percentage of quota used (detail with Bearer ADMIN_TOKEN)', responses: { '200': { description: 'OK' } } } },
    '/tenders': {
      get: {
        summary: 'Search tenders',
        parameters: [
          ...commonFilters,
          { name: 'status', in: 'query', schema: { type: 'string', enum: TENDER_STATUSES }, description: 'Values as the official API expects them' },
          { name: 'sort', in: 'query', schema: { type: 'string', enum: ['closing_asc', 'closing_desc', 'name'] } },
          ...pagination,
        ],
        responses: { '200': { description: 'Page of results', content: { 'application/json': { schema: page('TenderSummary') } } }, ...errors },
      },
    },
    '/tenders/{code}': {
      get: {
        summary: 'Tender detail',
        parameters: [{ name: 'code', in: 'path', required: true, schema: { type: 'string' }, example: '1509-5-L114' }],
        responses: { '200': { description: 'Full tender (dates, buyer, items, award)' }, '404': { description: 'Not found' }, ...errors },
      },
    },
    '/tenders/{code}/analysis': {
      get: {
        summary: 'AI analysis of a tender (if the agents service is enabled)',
        parameters: [{ name: 'code', in: 'path', required: true, schema: { type: 'string' }, example: '1509-5-L114' }],
        responses: {
          ...errors,
          '200': { description: 'Summary, conditions, key dates, risks and suggested questions. Header X-Analysis-Cache: HIT/MISS' },
          '404': { description: 'The tender does not exist or analysis is not enabled' },
          '422': { description: 'The model could not analyze the tender' },
          '503': { description: 'Analysis service unavailable (see Retry-After)' },
          '504': { description: 'The analysis took too long' },
        },
      },
    },
    '/purchase-orders': {
      get: {
        summary: 'Search purchase orders',
        parameters: [
          ...commonFilters,
          { name: 'status', in: 'query', schema: { type: 'string', enum: PURCHASE_ORDER_STATUSES }, description: 'Values as the official API expects them' },
          ...pagination,
        ],
        responses: { '200': { description: 'Page of results', content: { 'application/json': { schema: page('PurchaseOrderSummary') } } }, ...errors },
      },
    },
    '/purchase-orders/{code}': {
      get: {
        summary: 'Purchase order detail',
        parameters: [{ name: 'code', in: 'path', required: true, schema: { type: 'string' }, example: '2097-241-SE14' }],
        responses: { '200': { description: 'Full purchase order' }, '404': { description: 'Not found' }, ...errors },
      },
    },
    '/suppliers/{rut}': {
      get: {
        summary: 'Get the supplier code from a RUT',
        parameters: [{ name: 'rut', in: 'path', required: true, schema: { type: 'string' }, example: '70.017.820-K' }],
        responses: { '200': { description: 'Company', content: { 'application/json': { schema: { $ref: '#/components/schemas/Company' } } } }, '404': { description: 'Not registered' }, ...errors },
      },
    },
    '/buyers': {
      get: {
        summary: 'List/search buying organizations',
        parameters: pagination,
        responses: { '200': { description: 'Page of organizations', content: { 'application/json': { schema: page('Company') } } }, ...errors },
      },
    },
  },
  components: {
    schemas: {
      Meta: {
        type: 'object',
        properties: { fromCache: { type: 'boolean' }, updatedAt: { type: 'string', format: 'date-time' }, queryDate: { type: ['string', 'null'] } },
      },
      TenderSummary: {
        type: 'object',
        properties: {
          CodigoExterno: { type: 'string' },
          Nombre: { type: 'string' },
          CodigoEstado: { type: 'integer' },
          statusName: { type: 'string' },
          FechaCierre: { type: ['string', 'null'] },
        },
      },
      PurchaseOrderSummary: {
        type: 'object',
        properties: { Codigo: { type: 'string' }, Nombre: { type: 'string' }, CodigoEstado: { type: 'integer' }, statusName: { type: 'string' } },
      },
      Company: { type: 'object', properties: { CodigoEmpresa: { type: 'string' }, NombreEmpresa: { type: 'string' } } },
    },
  },
} as const;
