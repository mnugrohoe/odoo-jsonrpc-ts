import {
  OdooAuthError,
  OdooError,
  OdooHttpError,
  OdooNetworkError,
  OdooRpcError,
  OdooTimeoutError,
} from './errors.ts';
import { Limiter } from './limiter.ts';
import type {
  Domain,
  FetchLike,
  OdooClientOptions,
  OdooContext,
  OdooRecord,
  OdooVersionInfo,
  ReadGroupOptions,
  SearchOptions,
  SearchReadAllOptions,
  SearchReadOptions,
} from './types.ts';

/** Model methods that never write; safe to retry and to dedupe. */
const READ_METHODS = new Set([
  'search',
  'search_read',
  'search_count',
  'read',
  'read_group',
  'fields_get',
  'name_search',
  'name_get',
  'default_get',
  'check_access_rights',
  'exists',
]);

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

/**
 * Zero-dependency Odoo 16 client over the `/jsonrpc` endpoint.
 *
 * - JSON instead of XML (V8's native JSON.parse vs. a JS XML parser).
 * - One authenticate per client (single-flight), uid cached.
 * - Keep-alive connections via global fetch (undici).
 * - Concurrency limit, timeouts, retries for read-only calls, in-flight dedupe.
 */
export class OdooClient {
  readonly url: string;
  readonly db: string;
  readonly username: string;

  private readonly password: string;
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly dedupe: boolean;
  private readonly baseContext: OdooContext | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly headers: Record<string, string>;
  private readonly limiter: Limiter;
  private readonly onRequest: OdooClientOptions['onRequest'];

  private uid: number | undefined;
  private authPromise: Promise<number> | undefined;
  private readonly inflight = new Map<string, Promise<unknown>>();
  private nextId = 1;

  constructor(options: OdooClientOptions) {
    if (!options.url) throw new OdooError('OdooClient: `url` is required');
    if (!options.db) throw new OdooError('OdooClient: `db` is required');
    if (!options.username) throw new OdooError('OdooClient: `username` is required');
    if (!options.password) throw new OdooError('OdooClient: `password` is required');

    this.url = options.url.replace(/\/+$/, '');
    this.endpoint = `${this.url}/jsonrpc`;
    this.db = options.db;
    this.username = options.username;
    this.password = options.password;
    this.uid = options.uid;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.retries = options.retries ?? 2;
    this.dedupe = options.dedupeReads ?? true;
    this.baseContext = options.context;
    this.headers = options.headers ?? {};
    this.onRequest = options.onRequest;
    this.limiter = new Limiter(options.maxConcurrency ?? 8);

    const f = options.fetch ?? (globalThis.fetch as FetchLike | undefined);
    if (!f) throw new OdooError('OdooClient: no global fetch found (Node >= 18 required) — pass `fetch`');
    this.fetchImpl = f;
  }

  // ---------------------------------------------------------------- low level

  /**
   * Raw call to `/jsonrpc` → `{service, method, args}`.
   * `service` is `common`, `object` or `db`.
   */
  async rpc<T = unknown>(
    service: string,
    method: string,
    args: unknown[],
    meta: { retry?: boolean; model?: string; modelMethod?: string } = {},
  ): Promise<T> {
    const maxAttempts = meta.retry ? this.retries + 1 : 1;
    let attempt = 0;
    for (;;) {
      attempt++;
      const started = performance.now();
      try {
        const result = await this.limiter.run(() => this.post({ service, method, args }));
        this.report(service, method, meta, started, true, attempt);
        return result as T;
      } catch (err) {
        this.report(service, method, meta, started, false, attempt);
        if (attempt >= maxAttempts || !isRetryable(err)) throw err;
        // Exponential backoff with jitter: ~150ms, ~300ms, ...
        await sleep(150 * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5));
      }
    }
  }

  private async post(params: { service: string; method: string; args: unknown[] }): Promise<unknown> {
    const body = JSON.stringify({ jsonrpc: '2.0', method: 'call', params, id: this.nextId++ });
    const signal = AbortSignal.timeout(this.timeoutMs);

    let res: Response;
    try {
      res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...this.headers },
        body,
        signal,
      });
    } catch (err) {
      if ((err as Error)?.name === 'TimeoutError' || (err as Error)?.name === 'AbortError') {
        throw new OdooTimeoutError(this.timeoutMs);
      }
      throw new OdooNetworkError(err);
    }

    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      if ((err as Error)?.name === 'TimeoutError' || (err as Error)?.name === 'AbortError') {
        throw new OdooTimeoutError(this.timeoutMs);
      }
      throw new OdooNetworkError(err);
    }

    if (!res.ok) throw new OdooHttpError(res.status, text);

    let payload: JsonRpcResponse;
    try {
      payload = JSON.parse(text) as JsonRpcResponse;
    } catch {
      throw new OdooHttpError(res.status, text);
    }

    if (payload.error) {
      const e = payload.error;
      const rpcErr = new OdooRpcError(e.code, e.message, e.data as never);
      if (rpcErr.kind === 'access_denied') {
        // Credentials changed/revoked: forget uid so the next call re-authenticates.
        this.uid = undefined;
        throw Object.assign(new OdooAuthError(rpcErr.message), { cause: rpcErr });
      }
      throw rpcErr;
    }
    // Odoo omits `result` when the Python method returned None.
    return payload.result ?? null;
  }

  private report(
    service: string,
    method: string,
    meta: { model?: string; modelMethod?: string },
    started: number,
    ok: boolean,
    attempt: number,
  ): void {
    if (!this.onRequest) return;
    try {
      this.onRequest({
        service,
        method,
        model: meta.model,
        modelMethod: meta.modelMethod,
        durationMs: performance.now() - started,
        ok,
        attempt,
      });
    } catch {
      /* never let a logger break a request */
    }
  }

  // ---------------------------------------------------------------- auth

  /** Server version; does not require authentication. */
  version(): Promise<OdooVersionInfo> {
    return this.rpc<OdooVersionInfo>('common', 'version', [], { retry: true });
  }

  /**
   * Authenticate once and cache the uid. Concurrent callers share the same request.
   * Called automatically by every model method — you rarely need it directly.
   */
  async authenticate(force = false): Promise<number> {
    if (!force && this.uid !== undefined) return this.uid;
    if (!force && this.authPromise) return this.authPromise;

    const p = this.rpc<number | false>('common', 'authenticate', [this.db, this.username, this.password, {}], {
      retry: true,
    })
      .then((uid) => {
        if (!uid) throw new OdooAuthError();
        this.uid = uid;
        return uid;
      })
      .finally(() => {
        if (this.authPromise === p) this.authPromise = undefined;
      });
    this.authPromise = p;
    return p;
  }

  /** Current uid (undefined until authenticated). */
  get userId(): number | undefined {
    return this.uid;
  }

  // ---------------------------------------------------------------- execute_kw

  /**
   * Call any public model method: `model.method(*args, **kwargs)`.
   * Read-only methods are retried on transient errors and deduplicated while in flight.
   */
  async call<T = unknown>(
    model: string,
    method: string,
    args: unknown[] = [],
    kwargs: Record<string, unknown> = {},
  ): Promise<T> {
    const uid = await this.authenticate();
    const kw = this.withContext(kwargs);
    const isRead = READ_METHODS.has(method);
    const params = [this.db, uid, this.password, model, method, args, kw];
    const exec = () =>
      this.rpc<T>('object', 'execute_kw', params, { retry: isRead, model, modelMethod: method });

    if (!(isRead && this.dedupe)) return exec();

    const key = JSON.stringify([uid, model, method, args, kw]);
    const existing = this.inflight.get(key);
    if (existing) {
      this.onRequest?.({
        service: 'object',
        method: 'execute_kw',
        model,
        modelMethod: method,
        durationMs: 0,
        ok: true,
        attempt: 0,
        deduped: true,
      });
      return existing as Promise<T>;
    }
    const p = exec().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private withContext(kwargs: Record<string, unknown>): Record<string, unknown> {
    if (!this.baseContext) return kwargs;
    const ctx = kwargs.context as OdooContext | undefined;
    return { ...kwargs, context: { ...this.baseContext, ...ctx } };
  }

  // ---------------------------------------------------------------- CRUD helpers

  /** `search_read` — one round trip instead of `search` + `read`. Always pass `fields`! */
  searchRead<T extends OdooRecord = OdooRecord>(
    model: string,
    domain: Domain = [],
    options: SearchReadOptions = {},
  ): Promise<T[]> {
    return this.call<T[]>(model, 'search_read', [], compact({ domain, ...options }));
  }

  /** Fetch every matching record, paging in parallel. Ordered by `order` (default `id`). */
  async searchReadAll<T extends OdooRecord = OdooRecord>(
    model: string,
    domain: Domain = [],
    options: SearchReadAllOptions = {},
  ): Promise<T[]> {
    const { pageSize = 500, parallel = 4, order = 'id', ...rest } = options;
    const total = await this.searchCount(model, domain, { context: rest.context });
    if (total === 0) return [];

    const offsets: number[] = [];
    for (let o = 0; o < total; o += pageSize) offsets.push(o);

    const pages: T[][] = new Array(offsets.length);
    const gate = new Limiter(parallel);
    await Promise.all(
      offsets.map((offset, i) =>
        gate.run(async () => {
          pages[i] = await this.searchRead<T>(model, domain, { ...rest, order, offset, limit: pageSize });
        }),
      ),
    );
    return pages.flat();
  }

  search(model: string, domain: Domain = [], options: SearchOptions = {}): Promise<number[]> {
    const { context, ...kw } = options;
    return this.call<number[]>(model, 'search', [domain], compact({ ...kw, context }));
  }

  searchCount(model: string, domain: Domain = [], options: { context?: OdooContext } = {}): Promise<number> {
    return this.call<number>(model, 'search_count', [domain], compact({ context: options.context }));
  }

  /** `read` by ids. Records that no longer exist are simply missing from the result. */
  read<T extends OdooRecord = OdooRecord>(
    model: string,
    ids: number | number[],
    fields?: string[],
    options: { context?: OdooContext } = {},
  ): Promise<T[]> {
    const list = Array.isArray(ids) ? ids : [ids];
    if (list.length === 0) return Promise.resolve([]);
    return this.call<T[]>(model, 'read', [list], compact({ fields, context: options.context }));
  }

  /** Read one record by id, or `null` if it doesn't exist / isn't readable. */
  async readOne<T extends OdooRecord = OdooRecord>(
    model: string,
    id: number,
    fields?: string[],
    options: { context?: OdooContext } = {},
  ): Promise<T | null> {
    const rows = await this.searchRead<T>(model, [['id', '=', id]], { fields, limit: 1, context: options.context });
    return rows[0] ?? null;
  }

  /** Create one record → id. */
  create(model: string, values: Record<string, unknown>, options: { context?: OdooContext } = {}): Promise<number> {
    return this.call<number | number[]>(model, 'create', [values], compact({ context: options.context })).then(
      (r) => (Array.isArray(r) ? r[0]! : r),
    );
  }

  /** Create many records in ONE request (Odoo 16 `create` accepts a list) → ids. */
  async createMany(
    model: string,
    values: Record<string, unknown>[],
    options: { context?: OdooContext } = {},
  ): Promise<number[]> {
    if (values.length === 0) return [];
    const r = await this.call<number | number[]>(model, 'create', [values], compact({ context: options.context }));
    return Array.isArray(r) ? r : [r];
  }

  write(
    model: string,
    ids: number | number[],
    values: Record<string, unknown>,
    options: { context?: OdooContext } = {},
  ): Promise<boolean> {
    const list = Array.isArray(ids) ? ids : [ids];
    return this.call<boolean>(model, 'write', [list, values], compact({ context: options.context }));
  }

  unlink(model: string, ids: number | number[], options: { context?: OdooContext } = {}): Promise<boolean> {
    const list = Array.isArray(ids) ? ids : [ids];
    return this.call<boolean>(model, 'unlink', [list], compact({ context: options.context }));
  }

  /** Autocomplete: returns `[id, display_name][]`. */
  nameSearch(
    model: string,
    name = '',
    options: { domain?: Domain; operator?: string; limit?: number; context?: OdooContext } = {},
  ): Promise<Array<[number, string]>> {
    const { domain, operator, limit = 8, context } = options;
    return this.call(model, 'name_search', [], compact({ name, args: domain, operator, limit, context }));
  }

  /** Field metadata. Pass `attributes` (e.g. `['string','type','relation']`) to keep the payload small. */
  fieldsGet(
    model: string,
    options: { fields?: string[]; attributes?: string[]; context?: OdooContext } = {},
  ): Promise<Record<string, Record<string, unknown>>> {
    const { fields, attributes = ['string', 'type', 'relation', 'required', 'readonly', 'selection'], context } =
      options;
    return this.call(model, 'fields_get', [], compact({ allfields: fields, attributes, context }));
  }

  /** Aggregations done by PostgreSQL — use instead of pulling all rows into Node. */
  readGroup<T = Record<string, unknown>>(
    model: string,
    domain: Domain,
    fields: string[],
    groupby: string[],
    options: ReadGroupOptions = {},
  ): Promise<T[]> {
    const { lazy = false, ...rest } = options;
    return this.call<T[]>(model, 'read_group', [], compact({ domain, fields, groupby, lazy, ...rest }));
  }

  /** Bound helper for one model: `const partners = odoo.model('res.partner')`. */
  model(name: string): ModelProxy {
    return new ModelProxy(this, name);
  }
}

/** Convenience wrapper so you don't repeat the model name. */
export class ModelProxy {
  private readonly client: OdooClient;
  readonly name: string;

  constructor(client: OdooClient, name: string) {
    this.client = client;
    this.name = name;
  }

  call<T = unknown>(method: string, args?: unknown[], kwargs?: Record<string, unknown>): Promise<T> {
    return this.client.call<T>(this.name, method, args, kwargs);
  }
  searchRead<T extends OdooRecord = OdooRecord>(domain?: Domain, options?: SearchReadOptions): Promise<T[]> {
    return this.client.searchRead<T>(this.name, domain, options);
  }
  searchReadAll<T extends OdooRecord = OdooRecord>(domain?: Domain, options?: SearchReadAllOptions): Promise<T[]> {
    return this.client.searchReadAll<T>(this.name, domain, options);
  }
  search(domain?: Domain, options?: SearchOptions): Promise<number[]> {
    return this.client.search(this.name, domain, options);
  }
  searchCount(domain?: Domain, options?: { context?: OdooContext }): Promise<number> {
    return this.client.searchCount(this.name, domain, options);
  }
  read<T extends OdooRecord = OdooRecord>(ids: number | number[], fields?: string[]): Promise<T[]> {
    return this.client.read<T>(this.name, ids, fields);
  }
  readOne<T extends OdooRecord = OdooRecord>(id: number, fields?: string[]): Promise<T | null> {
    return this.client.readOne<T>(this.name, id, fields);
  }
  create(values: Record<string, unknown>, options?: { context?: OdooContext }): Promise<number> {
    return this.client.create(this.name, values, options);
  }
  createMany(values: Record<string, unknown>[], options?: { context?: OdooContext }): Promise<number[]> {
    return this.client.createMany(this.name, values, options);
  }
  write(ids: number | number[], values: Record<string, unknown>, options?: { context?: OdooContext }) {
    return this.client.write(this.name, ids, values, options);
  }
  unlink(ids: number | number[], options?: { context?: OdooContext }) {
    return this.client.unlink(this.name, ids, options);
  }
  nameSearch(name?: string, options?: Parameters<OdooClient['nameSearch']>[2]) {
    return this.client.nameSearch(this.name, name, options);
  }
  fieldsGet(options?: Parameters<OdooClient['fieldsGet']>[1]) {
    return this.client.fieldsGet(this.name, options);
  }
  readGroup<T = Record<string, unknown>>(
    domain: Domain,
    fields: string[],
    groupby: string[],
    options?: ReadGroupOptions,
  ): Promise<T[]> {
    return this.client.readGroup<T>(this.name, domain, fields, groupby, options);
  }
}

// ---------------------------------------------------------------- helpers

function compact(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k in obj) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

function isRetryable(err: unknown): boolean {
  if (err instanceof OdooNetworkError || err instanceof OdooTimeoutError) return true;
  if (err instanceof OdooHttpError) return RETRYABLE_STATUS.has(err.status);
  // psycopg2 serialization failures surface as server errors with this message
  if (err instanceof OdooRpcError) return /could not serialize access/i.test(err.debug ?? err.message);
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
