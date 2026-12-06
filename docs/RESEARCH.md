# Research notes — Odoo 16 external API

Sources: Odoo 16.0 branch on GitHub (`odoo/http.py`, `odoo/service/*.py`,
`odoo/addons/base/controllers/rpc.py`, `odoo/addons/base/models/res_users.py`,
`addons/web/controllers/{dataset,session}.py`) plus the official External API docs.

## 1. Endpoints

| Route | Declared as | Notes |
|---|---|---|
| `POST /xmlrpc/2/<service>` | `auth="none", csrf=False, save_session=False` | Python `xmlrpc.client.loads/dumps`, integer fault codes |
| `POST /xmlrpc/<service>` | same | legacy, string fault codes |
| `POST /jsonrpc` | `type='json', auth="none", save_session=False` | `jsonrpc(service, method, args)` → `dispatch_rpc` |
| `POST /web/session/authenticate` | `type='json', auth="none"` | creates a **cookie session** (web client) |
| `POST /web/dataset/call_kw[/<path>]` | `type='json', auth="user"` | needs session cookie, runs through `ir.http._dispatch` and session save |

`/jsonrpc` and `/xmlrpc/2/*` both call `dispatch_rpc(service, method, params)`, so they behave the same.
The only difference is serialization.

## 2. JSON-RPC envelope (odoo/http.py `JsonRPCDispatcher`)

```json
→ {"jsonrpc":"2.0","method":"call","params":{"service":"object","method":"execute_kw","args":[...]},"id":1}
← {"jsonrpc":"2.0","id":1,"result": ...}
← {"jsonrpc":"2.0","id":1,"error":{"code":200,"message":"Odoo Server Error",
     "data":{"name":"odoo.exceptions.UserError","message":"...","arguments":[...],"debug":"Traceback...","context":{}}}}
```

- The top-level `method` is ignored. Routing uses the URL path.
- `params` must be an object. Batch arrays are **not** supported.
- If the Python method returns `None`, there is no `result` key at all (`if result is not None`).
- The HTTP status is 200 even for errors. JSON-level `code` is 200 for generic errors, 100 for session expired, and 404 for not found.

## 3. Services

`common` (`odoo/service/common.py`):
- `version()` → `{server_version, server_version_info, server_serie, protocol_version}`
- `authenticate(db, login, password, user_agent_env)` → uid or `false`
- `login(db, login, password)` is the same as `authenticate` without the env

`object` (`odoo/service/model.py`):
- `execute_kw(db, uid, password, model, method, args, kwargs)` →
  `security.check(db, uid, password)` → `model.method(*args, **kwargs)`
- Private methods (names starting with `_`) are refused.
- Runs inside `retrying()`, which retries on PostgreSQL serialization failures server-side.

`db`: create, duplicate, drop, list, and so on. Rarely needed. Removed in Odoo 20.

## 4. Authentication cost

`res.users.check(db, uid, passwd)` is decorated with `@tools.ormcache('uid', 'passwd')`.
After the first successful check, every later call with the same uid and password is answered from the
worker's in-memory cache. API keys (Odoo 14+) go through `res.users.apikeys._check_credentials`,
which uses a pbkdf2 hash. That costs about 1 ms per check, but it is also covered by the ormcache.
So sending credentials on every `execute_kw` call is the intended design, and it is cheap.
Re-running `authenticate` on every call, as some wrappers do, wastes a round trip.

## 5. Why Node XML-RPC wrappers are slow

Measured with `bench/bench.ts` on Node 22:

- `xmlrpc` (used by `odoo-xmlrpc`, `odoo-await`, …) parses with `sax` in pure JS.
  Decoding a 5000-row `search_read` takes about 700 ms of **blocking** CPU. `JSON.parse` on the same data takes about 3 ms.
- XML is about 3.7x bigger on the wire because of `<member><name>…</name><value><string>…` tags around every value.
- `odoo-xmlrpc` creates a new client object for every `execute_kw`, and its API is callback-only.

## 6. Odoo value conventions

- Empty non-boolean fields come back as `false`.
- many2one → `[id, display_name]` or `false`.
- one2many / many2many → `number[]`.
- Datetimes are UTC strings `YYYY-MM-DD HH:MM:SS`. Dates are `YYYY-MM-DD`.
- x2many writes use commands: `(0,0,vals)` create, `(1,id,vals)` update, `(2,id)` delete,
  `(3,id)` unlink, `(4,id)` link, `(5,)` clear, `(6,0,ids)` set.
- `create` accepts a dict, or a list of dicts (`@api.model_create_multi`) in a single call.

## 7. Future

Odoo 19 introduces `POST /json/2/<model>/<method>` with `Authorization: bearer <api-key>`
and deprecates `/xmlrpc` and `/jsonrpc`. Removal is planned for Odoo 22. Odoo 16 does not have JSON-2.
