/** Odoo domain operators supported by Odoo 16. */
export type DomainOperator =
  | '='
  | '!='
  | '>'
  | '>='
  | '<'
  | '<='
  | '=?'
  | '=like'
  | 'like'
  | 'not like'
  | 'ilike'
  | 'not ilike'
  | '=ilike'
  | 'in'
  | 'not in'
  | 'child_of'
  | 'parent_of';

export type DomainLeaf = [field: string, operator: DomainOperator, value: unknown];
export type DomainLogic = '&' | '|' | '!';
/** Polish-notation domain, e.g. `['|', ['state','=','draft'], ['state','=','sent']]`. */
export type Domain = Array<DomainLeaf | DomainLogic>;

export type OdooContext = Record<string, unknown>;

/** Generic record shape. Odoo returns `false` for empty (non-boolean) fields. */
export type OdooRecord = { id: number } & Record<string, unknown>;

/** Many2one raw value: `[id, display_name]` or `false`. */
export type Many2OneValue = [number, string] | false;

export interface SearchReadOptions {
  fields?: string[];
  offset?: number;
  limit?: number;
  order?: string;
  context?: OdooContext;
}

export interface SearchOptions {
  offset?: number;
  limit?: number;
  order?: string;
  context?: OdooContext;
}

export interface ReadGroupOptions {
  offset?: number;
  limit?: number;
  orderby?: string;
  /** Odoo default is `true` (only first groupby level). The lib defaults to `false`. */
  lazy?: boolean;
  context?: OdooContext;
}

export interface SearchReadAllOptions extends Omit<SearchReadOptions, 'offset' | 'limit'> {
  /** Records per request. Default 500. */
  pageSize?: number;
  /** Max pages fetched in parallel (still bounded by client maxConcurrency). Default 4. */
  parallel?: number;
}

export interface OdooVersionInfo {
  server_version: string;
  server_version_info: [number, number, number, string, number, string];
  server_serie: string;
  protocol_version: number;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface OdooClientOptions {
  /** Base URL, e.g. `https://erp.example.com` (no trailing `/jsonrpc`). */
  url: string;
  db: string;
  /** Login (usually e-mail). */
  username: string;
  /** Password or API key (API key recommended, Odoo >= 14). */
  password: string;
  /** Skip the `authenticate` round-trip if you already know the user id. */
  uid?: number;
  /** Per-request timeout in ms. Default 30000. */
  timeoutMs?: number;
  /** Max in-flight requests to Odoo from this client. Default 8. */
  maxConcurrency?: number;
  /** Retries for read-only methods on network / 502 / 503 / 504 / 429. Default 2. */
  retries?: number;
  /** Context merged into every call (e.g. `{ lang: 'id_ID', tz: 'Asia/Jakarta' }`). */
  context?: OdooContext;
  /** Collapse identical concurrent read calls into one HTTP request. Default true. */
  dedupeReads?: boolean;
  /** Custom fetch (tests, proxies). Defaults to global `fetch`. */
  fetch?: FetchLike;
  /** Extra HTTP headers. */
  headers?: Record<string, string>;
  /** Called after every RPC with timing info (logging / metrics). */
  onRequest?: (info: RequestInfo) => void;
}

export interface RequestInfo {
  service: string;
  method: string;
  model?: string;
  modelMethod?: string;
  durationMs: number;
  ok: boolean;
  attempt: number;
  deduped?: boolean;
}
