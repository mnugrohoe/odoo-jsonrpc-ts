/**
 * Minimal Odoo 16 RPC emulator for tests/benchmarks.
 * Speaks both `/jsonrpc` and `/xmlrpc/2/{common,object}` with the same wire format as Odoo 16
 * (see odoo/http.py JsonRPCDispatcher and odoo/addons/base/controllers/rpc.py).
 */
import http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';

const require = createRequire(import.meta.url);

export interface MockOptions {
  records?: number;
  latencyMs?: number;
  /** Fail the first N object calls with HTTP 503 (retry tests). */
  fail503?: number;
}

export interface MockServer {
  url: string;
  port: number;
  stats: { jsonCalls: number; xmlCalls: number; authCalls: number; methods: string[] };
  state: { fail503: number };
  close(): Promise<void>;
}

export const DB = 'odoo16';
export const LOGIN = 'admin';
export const PASSWORD = 'secret-api-key';
export const UID = 2;

function makeProducts(n: number) {
  const rows: Record<string, unknown>[] = [];
  for (let i = 1; i <= n; i++) {
    rows.push({
      id: i,
      name: `Spare Part ${i} — Filter Oli HD ${i % 97}`,
      default_code: `SP-${String(i).padStart(6, '0')}`,
      list_price: Math.round(i * 1375.5) / 100,
      qty_available: i % 13,
      categ_id: [1 + (i % 7), `All / Spare Parts / Cat ${i % 7}`],
      uom_id: [1, 'Units'],
      active: true,
      barcode: i % 3 ? `899${String(i).padStart(10, '0')}` : false,
      write_date: '2026-12-01 08:30:00',
    });
  }
  return rows;
}

type Kw = Record<string, unknown>;

class RpcFault extends Error {
  name_: string;
  constructor(name: string, message: string) {
    super(message);
    this.name_ = name;
  }
}

export async function startMockOdoo(opts: MockOptions = {}): Promise<MockServer> {
  const products = makeProducts(opts.records ?? 1000);
  const created: Record<string, unknown>[] = [];
  const stats = { jsonCalls: 0, xmlCalls: 0, authCalls: 0, methods: [] as string[] };
  const state = { fail503: opts.fail503 ?? 0 };
  const latency = opts.latencyMs ?? 0;

  function pick(rec: Record<string, unknown>, fields?: string[]) {
    if (!fields || fields.length === 0) return rec;
    const out: Record<string, unknown> = { id: rec.id };
    for (const f of fields) out[f] = rec[f];
    return out;
  }

  function matches(rec: Record<string, unknown>, domain: unknown[]): boolean {
    // Supports simple AND-ed leaves with = , in, >, <, ilike — enough for tests.
    return domain.every((leaf) => {
      if (!Array.isArray(leaf)) return true;
      const [f, op, v] = leaf as [string, string, unknown];
      const x = rec[f];
      switch (op) {
        case '=':
          return x === v;
        case '!=':
          return x !== v;
        case 'in':
          return (v as unknown[]).includes(x);
        case '>':
          return (x as number) > (v as number);
        case '<':
          return (x as number) < (v as number);
        case 'ilike':
          return String(x).toLowerCase().includes(String(v).toLowerCase());
        default:
          return true;
      }
    });
  }

  function common(method: string, args: unknown[]) {
    if (method === 'version')
      return {
        server_version: '16.0',
        server_version_info: [16, 0, 0, 'final', 0, ''],
        server_serie: '16.0',
        protocol_version: 1,
      };
    if (method === 'authenticate') {
      stats.authCalls++;
      const [db, login, pw] = args as string[];
      return db === DB && login === LOGIN && pw === PASSWORD ? UID : false;
    }
    throw new RpcFault('builtins.Exception', `Method not found: ${method}`);
  }

  function object(method: string, args: unknown[]) {
    if (method !== 'execute_kw') throw new RpcFault('builtins.NameError', `Method not available ${method}`);
    const [db, uid, pw, model, fn, margs = [], kw = {}] = args as [string, number, string, string, string, unknown[], Kw];
    if (db !== DB || uid !== UID || pw !== PASSWORD) throw new RpcFault('odoo.exceptions.AccessDenied', 'Access Denied');
    stats.methods.push(`${model}.${fn}`);
    if (model === 'x.error') throw new RpcFault('odoo.exceptions.UserError', 'Stok tidak cukup');
    if (model === 'x.none') return null;
    if (model !== 'product.product') throw new RpcFault('builtins.KeyError', `Object ${model} doesn't exist`);

    const domain = ((kw.domain as unknown[]) ?? (margs[0] as unknown[]) ?? []) as unknown[];
    switch (fn) {
      case 'search_count':
        return products.filter((r) => matches(r, domain)).length;
      case 'search': {
        const off = (kw.offset as number) ?? 0;
        const lim = (kw.limit as number) ?? Infinity;
        return products.filter((r) => matches(r, domain)).slice(off, off + lim).map((r) => r.id);
      }
      case 'search_read': {
        const off = (kw.offset as number) ?? 0;
        const lim = (kw.limit as number) || Infinity;
        return products
          .filter((r) => matches(r, domain))
          .slice(off, off + lim)
          .map((r) => pick(r, kw.fields as string[]));
      }
      case 'read': {
        const ids = margs[0] as number[];
        return products.filter((r) => ids.includes(r.id as number)).map((r) => pick(r, kw.fields as string[]));
      }
      case 'create': {
        const vals = margs[0];
        const list = Array.isArray(vals) ? vals : [vals];
        const ids = list.map((v) => {
          const id = products.length + created.length + 1;
          created.push({ id, ...(v as Kw) });
          return id;
        });
        return Array.isArray(vals) ? ids : ids[0];
      }
      case 'write':
      case 'unlink':
        return true;
      case 'echo_context':
        return kw.context ?? {};
      default:
        throw new RpcFault('builtins.AttributeError', `no method ${fn}`);
    }
  }

  const { Serializer, Deserializer } = {
    Serializer: require('xmlrpc/lib/serializer.js'),
    Deserializer: require('xmlrpc/lib/deserializer.js'),
  };

  const server = http.createServer((req, res) => {
    const respond = () => {
      if (req.url === '/jsonrpc') {
        stats.jsonCalls++;
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const { service, method, args } = body.params;
          if (service === 'object' && state.fail503 > 0) {
            state.fail503--;
            res.writeHead(503, { 'Content-Type': 'text/plain' }).end('Service Unavailable');
            return;
          }
          const out: Record<string, unknown> = { jsonrpc: '2.0', id: body.id };
          try {
            const result = service === 'common' ? common(method, args) : object(method, args);
            if (result !== null && result !== undefined) out.result = result;
          } catch (e) {
            const f = e as RpcFault;
            out.error = {
              code: 200,
              message: 'Odoo Server Error',
              data: { name: f.name_ ?? 'builtins.Exception', debug: 'Traceback ...', message: f.message, arguments: [f.message], context: {} },
            };
          }
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out));
        });
        return;
      }
      const m = req.url?.match(/^\/xmlrpc\/2\/(common|object)$/);
      if (m) {
        stats.xmlCalls++;
        new Deserializer().deserializeMethodCall(req, (err: Error | null, method: string, params: unknown[]) => {
          let xml: string;
          if (err) xml = Serializer.serializeFault({ faultCode: 1, faultString: String(err) });
          else {
            try {
              const r = m[1] === 'common' ? common(method, params) : object(method, params);
              xml = Serializer.serializeMethodResponse(r ?? false);
            } catch (e) {
              xml = Serializer.serializeFault({ faultCode: 1, faultString: (e as Error).message });
            }
          }
          res.writeHead(200, { 'Content-Type': 'text/xml' }).end(xml);
        });
        return;
      }
      res.writeHead(404).end('not found');
    };
    if (latency) setTimeout(respond, latency);
    else respond();
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    stats,
    state,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
