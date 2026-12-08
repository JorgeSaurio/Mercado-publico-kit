# Mercado Público Kit 🇨🇱

Proyecto completo para trabajar con la **API pública de Mercado Público (ChileCompra)** y llevarla a una **web** o a una **app móvil**.

```
mercado-publico-kit/
├── packages/sdk/     → Cliente TypeScript tipado de la API oficial (reutilizable en cualquier proyecto Node)
├── apps/api/         → Backend seguro: oculta el ticket, cachea, controla la cuota y expone una API REST limpia
├── apps/web/         → Web React instalable (PWA) + empaquetado nativo Android/iOS con Capacitor
├── apps/agents/      → Servicio Python (FastAPI) de agentes: análisis de licitaciones con Claude (opcional)
├── docs/             → Guía de integración (React Native, Flutter, otros clientes) y despliegue
├── Dockerfile        → Imagen única backend + web
└── docker-compose.yml
```

## ¿Por qué un backend y no llamar a la API directamente desde la app?

La API oficial tiene restricciones que hacen inviable llamarla directo desde un navegador o un celular:

| Restricción de la API oficial | Cómo lo resuelve este kit |
|---|---|
| **Un ticket por persona**, personal y ligado a tu Clave Única | El ticket vive solo en el servidor (`.env`). La app nunca lo ve. |
| **10.000 peticiones diarias** por ticket, no ampliable | Caché por tipo de dato (histórico 12 h, hoy 10 min, organismos 24 h) + contador de cuota con freno antes del límite. |
| **Rechaza peticiones simultáneas** del mismo ticket | Cola serial con pausa mínima entre llamadas + reintentos con backoff. |
| Uso abusivo puede **bloquear el ticket o la IP** | Rate limit por cliente hacia tu backend y deduplicación: 100 usuarios pidiendo lo mismo = 1 llamada. |
| Fechas en `ddmmaaaa`, RUT con puntos y guion, estados con faltas de ortografía | El SDK normaliza todo: usas `YYYY-MM-DD`, RUT en cualquier formato y enums tipados. |
| Respuestas enormes (todas las licitaciones activas) | El backend pagina, filtra por texto (sin tildes) y ordena. |

## Inicio rápido

Requisitos: **Node.js 20+**.

```bash
npm install
cp .env.example .env

# Opción A: sin ticket, con datos de ejemplo ficticios
npm run dev:mock

# Opción B: con tu ticket real (edita MP_TICKET en .env)
npm run dev
```

- Web: http://localhost:5173
- API: http://localhost:3001/api/v1/salud
- Especificación OpenAPI: http://localhost:3001/api/v1/openapi.json (ábrela en editor.swagger.io o impórtala en Postman)

### Obtener el ticket

Se solicita en https://www.chilecompra.cl/api/ con Clave Única; llega por correo. Es uno por persona.

## Endpoints del backend (`/api/v1`)

| Método y ruta | Descripción | Parámetros |
|---|---|---|
| `GET /licitaciones` | Buscar licitaciones | `estado` (activas, publicada, cerrada, desierta, adjudicada, revocada, suspendida, todos), `fecha` (YYYY-MM-DD), `organismo`, `proveedor`, `q`, `orden` (cierre_asc, cierre_desc, nombre), `pagina`, `porPagina` (máx. 200) |
| `GET /licitaciones/:codigo` | Detalle completo (comprador, fechas, ítems, adjudicación) | — |
| `GET /licitaciones/:codigo/analisis` | Análisis con IA: resumen, condiciones, fechas clave, riesgos y preguntas sugeridas. Solo si el servicio de agentes está activado (`/salud` → `analisis: true`); cacheado 7 días | — |
| `GET /ordenes-compra` | Buscar órdenes de compra | `estado` (enviadaproveedor, aceptada, cancelada, recepcionconforme, pendienterecepcion, …, todos), `fecha`, `organismo`, `proveedor`, `q`, `pagina`, `porPagina` |
| `GET /ordenes-compra/:codigo` | Detalle completo (montos, proveedor, ítems) | — |
| `GET /proveedores/:rut` | Código de proveedor a partir del RUT (valida dígito verificador) | — |
| `GET /compradores` | Buscar organismos compradores | `q`, `pagina`, `porPagina` |
| `GET /estado` | Porcentaje de cuota usado hoy. Con `Authorization: Bearer <ADMIN_TOKEN>`: cifras exactas y estadísticas de caché | — |
| `GET /salud` | Healthcheck | — |

Respuesta de los listados:

```json
{
  "total": 1873,
  "pagina": 1,
  "porPagina": 25,
  "items": [{ "CodigoExterno": "1509-5-L114", "Nombre": "…", "CodigoEstado": 5, "EstadoNombre": "Publicada", "FechaCierre": "2026-11-20T15:00:00" }],
  "meta": { "desdeCache": true, "actualizado": "2026-11-19T03:48:08.181Z", "fechaConsulta": null }
}
```

Errores: `{ "error": "mensaje legible", "detalles": [...] }` con 400 (parámetros), 404 (no existe), 429 (límite/cuota), 502 (falla de Mercado Público).

## La web / app

Funciones incluidas:

- **Inicio**: buscador universal (palabra clave o código pegado), KPIs del día y licitaciones que cierran en ≤ 3 días.
- **Licitaciones**: filtros por estado, fecha, organismo y texto; orden por cierre; aviso de "cierra pronto"; detalle con fechas clave, montos, ítems y adjudicación; enlace a la ficha oficial y botón compartir (usa la hoja nativa en móvil).
- **Órdenes de compra**: filtros y detalle con totales, comprador, proveedor e ítems; enlace cruzado a la licitación de origen.
- **Proveedores**: RUT → código → sus órdenes y licitaciones.
- **Compradores**: buscador de organismos con accesos directos.
- **Favoritos**: guardados en el dispositivo, con exportación a CSV (abre en Excel).
- Filtros en la URL (los enlaces se pueden compartir), modo oscuro automático, diseño móvil con barra inferior, funciona offline con lo último consultado.

### Instalar como app

**PWA (sin tiendas):** al abrir la web publicada con HTTPS, el navegador ofrece "Instalar app" / "Agregar a pantalla de inicio".

**App nativa Android/iOS con Capacitor:**

```bash
# 1. En .env, apunta a tu backend PÚBLICO (dentro de la app no hay proxy):
#    VITE_API_URL=https://api.tudominio.cl
# 2. Cambia appId en apps/web/capacitor.config.ts (ej: cl.tuempresa.licitaciones)
cd apps/web
npx cap add android          # o: npx cap add ios (requiere macOS + Xcode)
npm run cap:android          # compila, sincroniza y abre Android Studio
```

Agrega `capacitor://localhost` (iOS) y `https://localhost` (Android) a `CORS_ORIGINS` del backend.

## Usar solo el SDK

```ts
import { MercadoPublicoClient } from '@mp/sdk';

const mp = new MercadoPublicoClient({ ticket: process.env.MP_TICKET! });

const activas = await mp.licitacionesActivas();
const adjudicadas = await mp.listarLicitaciones({ fecha: '2026-11-18', estado: 'adjudicada' });
const lic = await mp.obtenerLicitacion('1509-5-L114');
const prov = await mp.buscarProveedor('76.543.210-3');
const ocs = await mp.listarOrdenesCompra({ fecha: '2026-11-18', codigoProveedor: prov?.CodigoEmpresa });
console.log(mp.estadoCuota()); // { dia, usadas, limite, restantes }
```

También incluye utilidades: `validarRut`, `formatearRut`, `calcularDv`, `formatearFechaMP`, `hoyEnChile`, y tablas de estados y tipos de licitación.

## Despliegue

```bash
docker compose up -d --build     # backend + web + Redis + Postgres; API en http://127.0.0.1:3001 (publícala con un proxy inverso con TLS)
```

Requiere `REDIS_PASSWORD` y `POSTGRES_PASSWORD` en `.env`. Redis y Postgres quedan en una red interna sin salida a internet.

- **Redis** (`REDIS_URL`): caché, rate limits y cuota diaria compartidos, para correr **varias instancias** sin que cada una gaste cuota por separado. Si Redis cae, la API sigue con caché en memoria.
- **Postgres** (`DATABASE_URL`): guarda el histórico de licitaciones, órdenes de compra y compradores consultados (ya sin datos personales). Sirve para análisis y agentes sin gastar cuota, y como respaldo del detalle si Mercado Público falla o se agota la cuota. Las migraciones se aplican solas al arrancar. **Respáldalo** (`pg_dump`).

Ambos son opcionales: sin ellos el backend funciona como antes, en memoria y con una sola instancia. Para desarrollo: `docker compose -f docker-compose.dev.yml up -d`. Más detalles en [`docs/INTEGRACION.md`](docs/INTEGRACION.md).

### Agentes (análisis con IA, opcional)

`apps/agents` es un servicio Python (FastAPI + SDK de Anthropic) que analiza licitaciones con Claude (`claude-opus-5-5`, salida estructurada). Arquitectura:

```
Web ──► API Node ──(red interna, token)──► agentes (Python) ──► API de Anthropic
          │ límites, caché 7 días, quita datos personales
          └─ Redis / Postgres / Mercado Público (el servicio Python no los ve)
```

- El servicio Python **no recibe** el ticket de Mercado Público ni credenciales de Redis/Postgres: la API Node le envía solo los campos públicos de la licitación.
- Cada análisis nuevo cuesta en la API de Anthropic. Lo acotan `AGENTES_ANALISIS_POR_HORA` (por IP), `AGENTES_ANALISIS_GLOBAL_POR_HORA` y `AGENTES_ANALISIS_GLOBAL_POR_DIA` (totales); un análisis en caché no cuenta. Cada análisis envía como mucho ~60.000 caracteres de texto (descripción + hasta 100 ítems).
- **Configura además un límite de gasto mensual en el workspace de Anthropic** (Console → Limits): es la última barrera si algo falla.
- Correos, teléfonos y RUT que aparezcan en textos libres se enmascaran antes de enviarlos.
- Si la licitación cambia, cambia su huella y se analiza de nuevo.
- Un análisis nuevo puede tardar hasta ~3 minutos. Si hay un proxy inverso delante, sube su timeout para esa ruta (nginx: `proxy_read_timeout 240s;` en `location ~ /analisis$`).
- La red `egreso` del contenedor da salida a internet sin filtrar destinos; para restringirla a `api.anthropic.com` usa un proxy de egreso o el firewall del host.

```bash
# Docker: en .env define AGENTES_URL=http://agentes:8000, AGENTES_TOKEN (openssl rand -hex 32) y ANTHROPIC_API_KEY
docker compose --profile agentes up -d --build

# Local (requiere uv): en otra terminal, con AGENTES_TOKEN y ANTHROPIC_API_KEY exportadas
cd apps/agents && uv run uvicorn agentes.main:crear_app --factory --port 8000
# y en .env del backend: AGENTES_URL=http://localhost:8000 y el mismo AGENTES_TOKEN
```

## Pruebas

```bash
npm test          # SDK (URL, reintentos, cola, cuota, RUT, ticket oculto) y backend (caché, validación, CORS, CSP, config, errores, histórico)
npm run typecheck

# Integración con Redis y Postgres reales (se saltan si no están definidas). Usa una BD aparte: se borra.
docker compose -f docker-compose.dev.yml exec postgres createdb -U mp mp_test
TEST_REDIS_URL=redis://localhost:6379/15 TEST_DATABASE_URL=postgres://mp:mp_dev@localhost:5432/mp_test npm test

# Servicio de agentes (no llama a la API de Anthropic: usa dobles)
cd apps/agents && uv run pytest && uv run ruff check .
```

## Variables de entorno

| Variable | Por defecto | Descripción |
|---|---|---|
| `MP_TICKET` | — | Ticket de ChileCompra (obligatorio salvo en modo mock) |
| `MP_MOCK` | `false` | Usa datos de ejemplo ficticios |
| `PORT` | `3001` | Puerto del backend |
| `CORS_ORIGINS` | `http://localhost:5173,…` | Orígenes permitidos, separados por coma |
| `MP_DAILY_LIMIT` | `9500` | Freno de cuota diaria (el máximo oficial es 10.000) |
| `MP_MIN_INTERVAL_MS` | `250` | Pausa entre llamadas a la API oficial |
| `CLIENT_RATE_LIMIT_PER_MIN` | `120` | Peticiones por minuto por IP (IPv6: por subred /56) hacia tu backend |
| `CLIENT_MISS_LIMIT_PER_HOUR` | `150` | Consultas nuevas (no cacheadas) por IP y hora |
| `CLIENT_MISS_GLOBAL_PER_HOUR` | 15 % de `MP_DAILY_LIMIT` | Consultas nuevas por hora sumando a todos los clientes |
| `CACHE_MEMORIA_MAX_CHARS` | `15000000` | Tope de la caché en memoria (caracteres de JSON) |
| `HISTORICO_RETENCION_DIAS` | `730` | Días que se conserva el histórico desde su última actualización |
| `WEB_DIST` | — | Carpeta del build web para servirlo desde el backend |
| `TRUST_PROXY` | — | Ponlo en `1` si estás detrás de un proxy/balanceador |
| `REDIS_URL` | — | Redis para caché, rate limits y cuota compartidos entre instancias |
| `DATABASE_URL` | — | Postgres para el histórico |
| `AGENTES_URL` | — | URL del servicio de agentes (activa el análisis con IA) |
| `AGENTES_TOKEN` | — | Secreto compartido backend ↔ agentes (mín. 32 caracteres) |
| `AGENTES_ANALISIS_POR_HORA` | `10` | Análisis nuevos por IP y hora |
| `AGENTES_ANALISIS_GLOBAL_POR_HORA` | `100` | Análisis nuevos por hora sumando a todos los clientes |
| `AGENTES_ANALISIS_GLOBAL_POR_DIA` | `300` | Análisis nuevos por día sumando a todos los clientes (tope de gasto) |
| `ANTHROPIC_API_KEY` | — | Clave de Anthropic (solo la usa el servicio de agentes) |
| `VITE_API_URL` | vacío | URL del backend para el frontend (necesaria en la app nativa) |

## Notas y límites conocidos

- La API oficial **no publica un esquema formal ni códigos de error**; los tipos se basan en los campos observados y todo campo de detalle se trata como opcional.
- Las búsquedas por fecha/estado devuelven **solo datos básicos** (código, nombre, estado, cierre). El detalle requiere una consulta por código (1 petición cada una), por eso el detalle se pide solo al abrirlo.
- Filtrar por organismo o proveedor **exige una fecha**; si no la indicas, se usa la de hoy.
- ChileCompra recomienda las descargas masivas entre 22:00 y 07:00, y puede modificar o suspender el servicio.
- La **Compra Ágil** tiene documentación aparte y no está incluida.
- **Presupuesto global de consultas nuevas** (`CLIENT_MISS_GLOBAL_PER_HOUR`): protege la cuota del día ante muchas IP, pero quien controle muchas subredes (p. ej. un /48 IPv6 = 256 subredes /56) puede agotarlo durante esa hora. Es un compromiso aceptado: el resto del servicio sigue respondiendo desde caché y Postgres, y la cuota diaria no se agota.
- Este proyecto no es un servicio oficial de ChileCompra.
