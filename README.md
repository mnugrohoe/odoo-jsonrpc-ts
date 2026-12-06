# odoo-jsonrpc-fast

Zero-dependency, TypeScript-native **Odoo 16** client for **Node.js** and **Next.js** (server side).
It talks to Odoo's built-in `/jsonrpc` endpoint instead of XML-RPC, so Node never has to parse XML.

```
search_read 5000 rows x 8 fields    odoo-xmlrpc  978.9 ms   →   odoo-jsonrpc-fast  14.9 ms   (~65x)
```

## Why XML-RPC libraries feel slow in Node

Odoo exposes the same services (`common`, `object`, `db`) over **two** wire formats
(source: `odoo/addons/base/controllers/rpc.py` in the 16.0 branch):

| Endpoint | Format | Who parses it in Node |
|---|---|---|
| `/xmlrpc/2/common`, `/xmlrpc/2/object` | XML-RPC | a JavaScript SAX parser (`xmlrpc` → `sax`) |
| `/jsonrpc` | JSON-RPC 2.0 | V8's native `JSON.parse` (C++) |

Both endpoints end up calling the same Python method, `odoo.service.model.execute_kw`, so they return the same data.
The slowdown comes from the client side:

1. **XML parsing in JS.** For 5000 records, `xmlrpc`'s deserializer takes about **700 ms** of CPU. `JSON.parse` takes about **3 ms**. During those 700 ms the Node event loop is blocked, which stalls every other request in your Next.js server.
2. **Payload size.** The same 5000 rows are about 4.4 MB as XML and 1.2 MB as JSON.
3. **Library patterns.** Common wrappers create a new client for every call, expose callbacks only, and encourage `search` followed by `read`, which costs 2 round trips where `search_read` needs 1.

Odoo's `/jsonrpc` route is declared with `auth="none", save_session=False`. It doesn't touch sessions or cookies, which makes it cheaper than `/web/dataset/call_kw`. Credentials are checked by `res.users.check`, which is `@ormcache`d on the server, so sending the password or API key with every call is cheap.

More detail is in [`docs/RESEARCH.md`](docs/RESEARCH.md).

## Features

- **0 runtime dependencies.** Uses the global `fetch` (undici, keep-alive) on Node 18 and later.
- **Single-flight auth.** `authenticate` runs once, and concurrent first calls share it. You can also pass a known `uid` to skip it.
- **Concurrency limiter** (default 8) so a page burst can't take every Odoo worker.
- **Timeouts and retries.** Read-only methods are retried with backoff on network errors, 429/502/503/504, and serialization failures. Writes are **never** retried.
- **In-flight dedupe.** Identical concurrent reads, for example from several React Server Components, become one HTTP request.
- **Typed errors** with `kind`: `access_denied`, `access_error`, `missing_error`, `validation_error`, `user_error`, and more.
- Helpers: `searchRead`, `searchReadAll` (parallel paging), `readGroup`, `createMany` (one request), `nameSearch`, `fieldsGet`, `model()` proxy, `Command` (x2many), `m2o`, `falseToNull`, and date helpers.
- A `context` set on the client (lang, tz, company) is merged into every call.

## Install

```bash
npm i github:mnugrohoe/odoo-jsonrpc-fast
# or copy src/ into your project (about 850 lines, no deps)
```

## Usage

```ts
import { OdooClient, m2o } from 'odoo-jsonrpc-fast';

const odoo = new OdooClient({
  url: 'https://erp.example.com',
  db: 'prod',
  username: 'api@example.com',
  password: process.env.ODOO_API_KEY!, // API key recommended
  context: { lang: 'id_ID', tz: 'Asia/Jakarta' },
});

// One round trip. Always list the fields you need.
const parts = await odoo.searchRead('product.product', [['qty_available', '<', 5]], {
  fields: ['default_code', 'name', 'qty_available', 'categ_id'],
  order: 'qty_available asc',
  limit: 100,
});
parts.map((p) => ({ ...p, categ: m2o(p.categ_id) }));

// Let PostgreSQL aggregate instead of pulling rows into Node
const stockByLocation = await odoo.readGroup(
  'stock.quant',
  [['location_id.usage', '=', 'internal']],
  ['quantity:sum'],
  ['location_id'],
);

// All records, fetched in parallel pages
const all = await odoo.searchReadAll('stock.move', [['state', '=', 'done']], {
  fields: ['product_id', 'quantity_done', 'date'],
  pageSize: 1000,
});

// Model proxy + x2many commands
import { Command } from 'odoo-jsonrpc-fast';
const so = odoo.model('sale.order');
const id = await so.create({
  partner_id: 7,
  order_line: [Command.create({ product_id: 42, product_uom_qty: 3 })],
});
await odoo.call('sale.order', 'action_confirm', [[id]]);
```

### Next.js (App Router)

Create **one** client per server process. Reusing it keeps the cached uid, keep-alive sockets, and limiter.
`globalThis` makes the client survive hot reload in dev.

```ts
// lib/odoo.ts
import 'server-only';
import { OdooClient } from 'odoo-jsonrpc-fast';

const g = globalThis as unknown as { __odoo?: OdooClient };

export const odoo =
  g.__odoo ??
  new OdooClient({
    url: process.env.ODOO_URL!,
    db: process.env.ODOO_DB!,
    username: process.env.ODOO_USER!,
    password: process.env.ODOO_API_KEY!,
    maxConcurrency: 6,
    context: { lang: 'id_ID', tz: 'Asia/Jakarta' },
  });

if (process.env.NODE_ENV !== 'production') g.__odoo = odoo;
```

```tsx
// app/stock/page.tsx (Server Component)
import { odoo } from '@/lib/odoo';

export default async function Page() {
  const rows = await odoo.searchRead('product.product', [['type', '=', 'product']], {
    fields: ['default_code', 'name', 'qty_available'],
    limit: 200,
  });
  return <pre>{JSON.stringify(rows, null, 2)}</pre>;
}
```

Never import the client into a `'use client'` file. The API key must stay on the server.

### Errors

```ts
import { OdooRpcError, OdooAuthError } from 'odoo-jsonrpc-fast';

try {
  await odoo.call('stock.picking', 'button_validate', [[pickingId]]);
} catch (e) {
  if (e instanceof OdooAuthError) {/* bad / revoked API key */}
  else if (e instanceof OdooRpcError && e.kind === 'user_error') {
    // e.message is the message Odoo shows to users, e.g. "Stok tidak cukup"
  } else throw e;
}
```

### Metrics / logging

```ts
new OdooClient({ ..., onRequest: (i) => console.log(i.model, i.modelMethod, i.durationMs.toFixed(0) + 'ms', i.ok) });
```

## Performance tips for Odoo itself

- Always pass `fields`. Without it, Odoo computes every field, including expensive computed ones and big binaries such as images.
- Use `search_read` (1 round trip) instead of `search` followed by `read` (2 round trips).
- Use `read_group` for totals and dashboards.
- Use `createMany` (a list passed to `create`) instead of N separate `create` calls.
- Keep `maxConcurrency` at or below the number of Odoo `workers` you can spare.
- Filter on stored, indexed fields. Domains on non-stored computed fields are slow.

## Benchmark

`npm run bench` runs both libraries against a local Odoo-16 emulator (`test/mock-odoo.ts`) with identical data.
The XML numbers also include the emulator's JS XML encoding. The **parse-only** line isolates the pure client cost.

```
Node v22.23.5 — median of N runs (lower is better)

| Scenario                                   | odoo-xmlrpc | odoo-jsonrpc-fast | Speed-up |
|--------------------------------------------|------------:|------------------:|---------:|
| search_read 5000 rows x 8 fields           |    978.9 ms |           14.9 ms |    65.7x |
| search_read 500 rows x 8 fields            |     89.3 ms |            2.7 ms |    32.9x |
| 200 small search_count calls fired at once |    107.6 ms |           97.5 ms |     1.1x |

Wire size for 5000 rows: JSON 1192 KB vs XML 4414 KB
Parse-only, 5000 rows: XML 701.2 ms vs JSON 3.1 ms (229x)
```

On a real server, the Python side also gets cheaper with JSON (`json.dumps` instead of `xmlrpc.client.dumps`), and the payload is about 3.7x smaller over the network.
Small calls are dominated by network latency and Odoo's own work, so the speed-up there is small.

## Compatibility

- Built and verified against the **Odoo 16.0** source. The same `/jsonrpc` contract exists in Odoo 13 through 18.
- Odoo 19+ deprecates `/xmlrpc` and `/jsonrpc` in favour of the new `/json/2/<model>/<method>` API. Removal is planned for Odoo 22. A JSON-2 transport can be added later without changing this API.
- Odoo Online / SaaS: external API access depends on your plan.

## Development

```bash
npm i
npm test         # node:test, against the emulator
npm run typecheck
npm run build    # → dist/
npm run bench
```

## Ringkasan (Bahasa Indonesia)

Library ini menggantikan wrapper XML-RPC yang lambat di Node. Penyebab utamanya: parsing XML di JavaScript memblok event loop (~700 ms untuk 5000 baris), sedangkan `JSON.parse` hanya ~3 ms. Library ini memakai endpoint bawaan Odoo `/jsonrpc` dan tidak butuh dependency apa pun. Fiturnya: auth sekali saja, koneksi keep-alive, pembatas konkurensi, retry khusus untuk operasi baca, dan dedupe request. Untuk Next.js, buat satu instance di `lib/odoo.ts`, lalu pakai hanya di server.

## License

MIT
