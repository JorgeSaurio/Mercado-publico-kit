# Integration guide

The backend (`apps/api`) is the single access point. Any client (the web app included, a React Native or Flutter app, Power BI, Excel or a script) consumes `/api/v1` without knowing the ticket.

```
[ Web / PWA ]────┐
[ Native app ]───┼──► Your backend /api/v1 ──(queue + cache + quota)──► api.mercadopublico.cl
[ Others ]───────┘         (ticket here)
```

## 1. From React Native / Expo

```ts
const API = 'https://api.yourdomain.com/api/v1';

export async function activeTenders(page = 1, q = '') {
  const params = new URLSearchParams({ status: 'activas', page: String(page), perPage: '25' });
  if (q) params.set('q', q);
  const res = await fetch(`${API}/tenders?${params}`);
  if (!res.ok) throw new Error((await res.json()).error);
  return res.json(); // { total, page, perPage, items, meta }
}
```

You can import the SDK's types and constants (`@mp/sdk`) for autocompletion: copy `packages/sdk/src/types.ts` and `constants.ts` or publish the package to a private registry. Don't use `MercadoPublicoClient` inside the app: it would expose the ticket.

## 2. From Flutter (Dart)

```dart
import 'dart:convert';
import 'package:http/http.dart' as http;

const api = 'https://api.yourdomain.com/api/v1';

Future<Map<String, dynamic>> tenderDetail(String code) async {
  final r = await http.get(Uri.parse('$api/tenders/${Uri.encodeComponent(code)}'));
  if (r.statusCode != 200) throw Exception(jsonDecode(r.body)['error']);
  return jsonDecode(r.body);
}
```

## 3. From Excel / Power BI / Google Sheets

- **Power BI / Excel (Power Query):** Get data → Web → `https://api.yourdomain.com/api/v1/tenders?status=adjudicada&date=2026-11-18&perPage=200` → expand `items`.
- **Google Sheets:** `=IMPORTDATA()` doesn't read JSON; use Apps Script with `UrlFetchApp.fetch(url)` and `JSON.parse`.

## 4. Recommended deployment

| Scenario | Recommendation |
|---|---|
| Testing or internal use | `docker compose up -d` on a VPS, behind Nginx/Caddy with HTTPS |
| No servers to manage | Railway, Render or Fly.io with the `Dockerfile` (1 instance, or several with `REDIS_URL`) |
| Web on a CDN + separate API | Publish `apps/web/dist` on Netlify/Vercel/Cloudflare Pages with `VITE_API_URL` pointing to the backend and add that domain to `CORS_ORIGINS` |

**Important:** run **a single backend instance**, or set `REDIS_URL` so the cache, rate limits and quota counter are shared. Several instances without shared state multiply the calls, and the anti-concurrency queue is no longer global, which causes "simultaneous requests" errors.

## 5. Ideas to extend it

- **Alerts:** a nightly job (22:00–07:00, as ChileCompra recommends) that checks active tenders by keywords or categories and sends email/push.
- **Analytics on the history:** the Postgres history (`DATABASE_URL`) already stores the tenders and purchase orders queried; use it for spending per buyer, frequent suppliers or unit prices.
- **Authentication:** if the app is for your company, protect the backend with an API key or login (middleware before the `/api/v1` router).
- **Bulk data:** for whole-year analysis, use ChileCompra's open data (bulk downloads) instead of the API, which is meant for one-off queries.

## 6. Adding a new endpoint

1. If it is a new route of the official API, add the method in `packages/sdk/src/client.ts` using `this.get(path, params)` (it inherits the queue, retries and quota).
2. Add it to `DataSource` (`apps/api/src/source.ts`) and to the sample source (`mock.ts`).
3. Wrap it with the cache in `service.ts` and expose the route with zod validation in `app.ts`.
4. Document it in `openapi.ts` and add a test in `apps/api/test/app.test.ts`.
