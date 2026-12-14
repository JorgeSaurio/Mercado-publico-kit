# Mercado Público Kit 🇨🇱

Note: This repository is currently a practice project and is not intended for production use. If you run this project locally, keep your Mercado Público API key secure and always ensure your .env file is listed in .gitignore.

A complete toolkit to work with the **public API of Mercado Público (ChileCompra)**, Chile's government procurement platform, and bring it to a **website** or a **mobile app**.

```
mercado-publico-kit/
├── packages/sdk/     → Typed TypeScript client for the official API (reusable in any Node project)
├── apps/api/         → Secure backend: hides the ticket, caches, controls the quota and exposes a clean REST API
├── apps/web/         → Installable React web app (PWA) + native Android/iOS packaging with Capacitor
├── apps/agents/      → Python (FastAPI) agents service: AI tender analysis with the LLM provider of your choice (optional)
├── docs/             → Integration guide (React Native, Flutter, other clients) and deployment
├── Dockerfile        → Single image: backend + web
└── docker-compose.yml
```

## Why a backend instead of calling the API directly from the app?

The official API has restrictions that make calling it directly from a browser or a phone unworkable:

| Official API restriction | How this kit solves it |
|---|---|
| **One ticket per person**, personal and tied to your Clave Única | The ticket lives only on the server (`.env`). The app never sees it. |
| **10,000 requests per day** per ticket, cannot be raised | Per-data-type cache (history 12 h, today 10 min, buyers 24 h) + a quota counter that brakes before the limit. |
| **Rejects simultaneous requests** from the same ticket | Serial queue with a minimum pause between calls + retries with backoff. |
| Abusive use can **block the ticket or the IP** | Per-client rate limit to your backend and deduplication: 100 users asking for the same thing = 1 call. |
| Dates as `ddmmyyyy`, RUTs with dots and dash, misspelled statuses | The SDK normalizes everything: you use `YYYY-MM-DD`, RUTs in any format and typed enums. |
| Huge responses (all active tenders) | The backend paginates, filters by text (accent-insensitive) and sorts. |

## Quick start

Requirements: **Node.js 24.22.3+** (Capacitor 9 needs Node 24).

```bash
npm install
cp .env.example .env

# Option A: no ticket, with fictitious sample data
npm run dev:mock

# Option B: with your real ticket (edit MP_TICKET in .env)
npm run dev
```

- Web: http://localhost:5173
- API: http://localhost:3001/api/v1/health
- OpenAPI spec: http://localhost:3001/api/v1/openapi.json (open it in editor.swagger.io or import it into Postman)

### Getting a ticket

Request it at https://www.chilecompra.cl/api/ with Clave Única; it arrives by email. There is one per person.

## Backend endpoints (`/api/v1`)

| Method and path | Description | Parameters |
|---|---|---|
| `GET /tenders` | Search tenders | `status` (activas, publicada, cerrada, desierta, adjudicada, revocada, suspendida, todos), `date` (YYYY-MM-DD), `buyer`, `supplier`, `q`, `sort` (closing_asc, closing_desc, name), `page`, `perPage` (max. 200) |
| `GET /tenders/:code` | Full detail (buyer, dates, items, award) | — |
| `GET /tenders/:code/analysis` | AI analysis: summary, conditions, key dates, risks and suggested questions. Only if the agents service is enabled (`/health` → `analysis: true`); cached for 7 days | — |
| `GET /purchase-orders` | Search purchase orders | `status` (enviadaproveedor, aceptada, cancelada, recepcionconforme, pendienterecepcion, …, todos), `date`, `buyer`, `supplier`, `q`, `page`, `perPage` |
| `GET /purchase-orders/:code` | Full detail (amounts, supplier, items) | — |
| `GET /suppliers/:rut` | Supplier code from a RUT (validates the check digit) | — |
| `GET /buyers` | Search government buyers | `q`, `page`, `perPage` |
| `GET /status` | Percentage of today's quota used. With `Authorization: Bearer <ADMIN_TOKEN>`: exact figures and cache stats | — |
| `GET /health` | Healthcheck | — |

`status` values are passed through to the official API, so they keep its Spanish names.

List response:

```json
{
  "total": 1873,
  "page": 1,
  "perPage": 25,
  "items": [{ "CodigoExterno": "1509-5-L114", "Nombre": "…", "CodigoEstado": 5, "statusName": "Published", "FechaCierre": "2026-11-20T15:00:00" }],
  "meta": { "fromCache": true, "updatedAt": "2026-11-19T03:48:08.181Z", "queryDate": null }
}
```

Item fields (`CodigoExterno`, `Nombre`, …) are the official API's own names and are returned unchanged.

Errors: `{ "error": "readable message", "details": [...] }` with 400 (parameters), 404 (not found), 429 (limit/quota), 502 (Mercado Público failure).

## The web / app

Included features:

- **Home**: universal search box (keyword or pasted code), today's KPIs and tenders closing in ≤ 3 days.
- **Tenders**: filters by status, date, buyer and text; sort by closing date; "closing soon" notice; detail with key dates, amounts, items and award; link to the official record and a share button (uses the native share sheet on mobile).
- **Purchase orders**: filters and detail with totals, buyer, supplier and items; cross-link to the originating tender.
- **Suppliers**: RUT → code → their orders and tenders.
- **Buyers**: government body search with shortcuts.
- **Saved**: stored on the device, with CSV export (opens in Excel).
- Filters in the URL (links can be shared), automatic dark mode, mobile layout with a bottom bar, works offline with the latest data viewed.

### Installing as an app

**PWA (no app stores):** when you open the published site over HTTPS, the browser offers "Install app" / "Add to home screen".

**Native Android/iOS app with Capacitor:**

```bash
# 1. In .env, point to your PUBLIC backend (there is no proxy inside the app):
#    VITE_API_URL=https://api.yourdomain.com
# 2. Change appId in apps/web/capacitor.config.ts (e.g. com.yourcompany.tenders)
cd apps/web
npx cap add android          # or: npx cap add ios (requires macOS + Xcode)
npm run cap:android          # builds, syncs and opens Android Studio
```

Add `capacitor://localhost` (iOS) and `https://localhost` (Android) to the backend's `CORS_ORIGINS`.

## Using only the SDK

```ts
import { MercadoPublicoClient } from '@mp/sdk';

const mp = new MercadoPublicoClient({ ticket: process.env.MP_TICKET! });

const active = await mp.activeTenders();
const awarded = await mp.listTenders({ date: '2026-11-18', status: 'adjudicada' });
const tender = await mp.getTender('1509-5-L114');
const supplier = await mp.findSupplier('76.543.210-3');
const orders = await mp.listPurchaseOrders({ date: '2026-11-18', supplierCode: supplier?.CodigoEmpresa });
console.log(mp.quotaStatus()); // { day, used, limit, remaining }
```

It also includes utilities: `isValidRut`, `formatRut`, `computeRutCheckDigit`, `formatMpDate`, `todayInChile`, and tables of tender statuses and types.

## Deployment

```bash
docker compose up -d --build     # backend + web + Redis + Postgres; API at http://127.0.0.1:3001 (expose it through a TLS reverse proxy)
```

Requires `REDIS_PASSWORD` and `POSTGRES_PASSWORD` in `.env`. Redis and Postgres sit on an internal network with no internet access.

- **Redis** (`REDIS_URL`): shared cache, rate limits and daily quota, so you can run **several instances** without each one spending quota separately. If Redis goes down, the API keeps working with an in-memory cache.
- **Postgres** (`DATABASE_URL`): stores the history of tenders, purchase orders and buyers queried (with personal data already removed). Useful for analysis and agents without spending quota, and as a fallback for detail pages if Mercado Público fails or the quota runs out. Migrations run automatically at startup. **Back it up** (`pg_dump`).

Both are optional: without them the backend runs in memory with a single instance. For development: `docker compose -f docker-compose.dev.yml up -d`. More details in [`docs/INTEGRATION.md`](docs/INTEGRATION.md).

### Upgrading from a previous version

Version 2 renamed the API routes, query parameters, SDK methods, environment variables and database tables to English:

- **Stop every instance before upgrading** (no rolling update): old instances would query tables that no longer exist, and they use different Redis keys for the quota and the analysis lock, so the same analysis could be paid twice.
- Rename your `.env` variables (see the table below and `.env.example`). The backend and the agents service refuse to start if they find a v1 name, and tell you the new one.
- The database is migrated automatically at startup (migration 2 renames tables and columns).
- The shared Redis quota counter uses a new key, so the daily count starts again from zero on the day you deploy.
- Clients of the REST API must switch to the new routes and parameters.

### Agents (AI analysis, optional)

`apps/agents` is a Python service (FastAPI) that analyzes tenders with an LLM and returns a validated, structured result. It is **provider-agnostic**: choose the provider with `AGENTS_PROVIDER`.

| `AGENTS_PROVIDER` | API used | `AGENTS_MODEL` | Key |
|---|---|---|---|
| `anthropic` (default) | Anthropic SDK, native structured output | optional (default `claude-opus-5-5`) | `AGENTS_API_KEY` or `ANTHROPIC_API_KEY` |
| `openai` | OpenAI | required | `AGENTS_API_KEY` |
| `deepseek` | DeepSeek (OpenAI-compatible) | required | `AGENTS_API_KEY` |
| `kimi` | Moonshot AI / Kimi (OpenAI-compatible) | required | `AGENTS_API_KEY` |
| `gemini` | Google Gemini (OpenAI-compatible endpoint) | required | `AGENTS_API_KEY` |
| `openai-compatible` | Any OpenAI-compatible endpoint (OpenRouter, Mistral, Groq, Ollama, vLLM…) set in `AGENTS_BASE_URL` | required | `AGENTS_API_KEY` (optional for local servers) |

Non-Anthropic providers are called through the OpenAI SDK in JSON mode; the response is validated against the same schema, and an invalid answer returns an error instead of bad data. Use a model that follows JSON instructions reliably. `AGENTS_OUTPUT_LANGUAGE` (default `English`) sets the language of the analysis, e.g. `Spanish`.

Architecture:

```
Web ──► Node API ──(internal network, token)──► agents (Python) ──► LLM provider API
          │ limits, 7-day cache, strips personal data
          └─ Redis / Postgres / Mercado Público (the Python service never sees them)
```

- The Python service **does not receive** the Mercado Público ticket or Redis/Postgres credentials: the Node API sends it only the tender's public fields.
- Every new analysis costs money with your provider. It is capped by `AGENTS_ANALYSIS_PER_HOUR` (per IP), `AGENTS_ANALYSIS_GLOBAL_PER_HOUR` and `AGENTS_ANALYSIS_GLOBAL_PER_DAY` (totals); a cached analysis doesn't count. Each analysis sends at most ~60,000 characters of text (description + up to 100 items).
- **Also set a monthly spending limit in your provider's console**: it is the last line of defense if something fails.
- Emails, phone numbers and RUTs found in free text are masked before sending.
- If the tender changes, or you switch provider or model, its fingerprint changes and it is analyzed again.
- With an API key, `AGENTS_BASE_URL` must use `https://` unless it points to localhost or a private network.
- A new analysis can take up to ~3 minutes. If there is a reverse proxy in front, raise its timeout for that route (nginx: `proxy_read_timeout 240s;` in `location ~ /analysis$`).
- The container's `egress` network allows outbound internet without filtering destinations; to restrict it to your provider's host use an egress proxy or the host firewall.

```bash
# Docker: in .env set AGENTS_URL=http://agents:8000, AGENTS_TOKEN (openssl rand -hex 32),
# AGENTS_PROVIDER, AGENTS_MODEL and AGENTS_API_KEY
docker compose --profile agents up -d --build

# Local (requires uv): in another terminal, with the AGENTS_* variables exported
cd apps/agents && uv run uvicorn mp_agents.main:create_app --factory --port 8000
# and in the backend .env: AGENTS_URL=http://localhost:8000 and the same AGENTS_TOKEN
```

## Tests

```bash
npm test          # SDK (URL, retries, queue, quota, RUT, hidden ticket) and backend (cache, validation, CORS, CSP, config, errors, history)
npm run typecheck

# Integration with real Redis and Postgres (skipped if not set). Use a separate DB: it gets wiped.
docker compose -f docker-compose.dev.yml exec postgres createdb -U mp mp_test
TEST_REDIS_URL=redis://localhost:6379/15 TEST_DATABASE_URL=postgres://mp:mp_dev@localhost:5432/mp_test npm test

# Agents service (never calls a real model API: uses test doubles)
cd apps/agents && uv run pytest && uv run ruff check .
```

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `MP_TICKET` | — | ChileCompra ticket (required except in mock mode) |
| `MP_MOCK` | `false` | Use fictitious sample data |
| `PORT` | `3001` | Backend port |
| `CORS_ORIGINS` | `http://localhost:5173,…` | Allowed origins, comma-separated |
| `MP_DAILY_LIMIT` | `9500` | Daily quota brake (the official maximum is 10,000) |
| `MP_MIN_INTERVAL_MS` | `250` | Pause between calls to the official API |
| `CLIENT_RATE_LIMIT_PER_MIN` | `120` | Requests per minute per IP (IPv6: per /56 subnet) to your backend |
| `CLIENT_MISS_LIMIT_PER_HOUR` | `150` | New (uncached) queries per IP per hour |
| `CLIENT_MISS_GLOBAL_PER_HOUR` | 15 % of `MP_DAILY_LIMIT` | New queries per hour across all clients |
| `CACHE_MEMORY_MAX_CHARS` | `15000000` | In-memory cache cap (JSON characters) |
| `HISTORY_RETENTION_DAYS` | `730` | Days history is kept since its last update |
| `WEB_DIST` | — | Web build folder to serve it from the backend |
| `TRUST_PROXY` | — | Set to `1` if you are behind a proxy/load balancer |
| `ADMIN_TOKEN` | — | Token to see full `/status` details |
| `REDIS_URL` | — | Redis for cache, rate limits and quota shared across instances |
| `DATABASE_URL` | — | Postgres for history |
| `AGENTS_URL` | — | Agents service URL (enables AI analysis) |
| `AGENTS_TOKEN` | — | Shared secret backend ↔ agents (min. 32 characters) |
| `AGENTS_ANALYSIS_PER_HOUR` | `10` | New analyses per IP per hour |
| `AGENTS_ANALYSIS_GLOBAL_PER_HOUR` | `100` | New analyses per hour across all clients |
| `AGENTS_ANALYSIS_GLOBAL_PER_DAY` | `300` | New analyses per day across all clients (spending cap) |
| `AGENTS_PROVIDER` | `anthropic` | LLM provider (agents service only, see above) |
| `AGENTS_MODEL` | — | Model name (required except with `anthropic`) |
| `AGENTS_API_KEY` | — | Provider API key |
| `AGENTS_BASE_URL` | — | Endpoint for `openai-compatible` |
| `AGENTS_OUTPUT_LANGUAGE` | `English` | Language of the analysis |
| `AGENTS_EFFORT` | `medium` | Reasoning effort (Anthropic only) |
| `AGENTS_MAX_OUTPUT_TOKENS` | `16000` / `8000` | Output token cap (Anthropic / others) |
| `VITE_API_URL` | empty | Backend URL for the frontend (needed in the native app) |
| `VITE_CONTROLLER_NAME`, `VITE_CONTROLLER_RUT`, `VITE_PRIVACY_CONTACT` | — | Data controller details for the privacy page |
| `VITE_AI_PROVIDER_NAME` | — | AI provider name shown on the privacy page |

## Notes and known limits

- The official API **does not publish a formal schema or error codes**; types are based on observed fields and every detail field is treated as optional.
- Searches by date/status return **only basic data** (code, name, status, closing). The detail requires one query per code (1 request each), which is why the detail is fetched only when opened.
- Filtering by buyer or supplier **requires a date**; if you don't provide one, today's date is used.
- ChileCompra recommends bulk downloads between 22:00 and 07:00, and may modify or suspend the service.
- **Compra Ágil** has separate documentation and is not included.
- **Global budget of new queries** (`CLIENT_MISS_GLOBAL_PER_HOUR`): protects the day's quota from many IPs, but whoever controls many subnets (e.g. an IPv6 /48 = 256 /56 subnets) can exhaust it for that hour. This is an accepted trade-off: the rest of the service keeps answering from cache and Postgres, and the daily quota is not exhausted.
- This project is not an official ChileCompra service.
