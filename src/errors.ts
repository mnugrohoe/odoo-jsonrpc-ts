/** Shape of `error.data` returned by Odoo 16 `serialize_exception`. */
export interface OdooErrorData {
  name?: string;
  message?: string;
  debug?: string;
  arguments?: unknown[];
  context?: Record<string, unknown>;
}

export type OdooErrorKind =
  | 'access_denied' // wrong login/password/API key
  | 'access_error' // ACL / record rule
  | 'missing_error' // record deleted / does not exist
  | 'validation_error' // constraint failed
  | 'user_error' // business error raised by a module
  | 'session_expired'
  | 'not_found'
  | 'server_error';

/** Base class for every error thrown by this library. */
export class OdooError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'OdooError';
  }
}

/** Odoo answered with a JSON-RPC `error` object. */
export class OdooRpcError extends OdooError {
  readonly kind: OdooErrorKind;
  readonly code: number;
  /** Python exception class, e.g. `odoo.exceptions.AccessError`. */
  readonly exceptionName: string | undefined;
  /** Server traceback (only useful for debugging; do not show to end users). */
  readonly debug: string | undefined;
  readonly data: OdooErrorData | undefined;

  constructor(code: number, message: string, data?: OdooErrorData) {
    super(data?.message || message);
    this.name = 'OdooRpcError';
    this.code = code;
    this.data = data;
    this.exceptionName = data?.name;
    this.debug = data?.debug;
    this.kind = classify(code, data?.name);
  }
}

/** Login failed (`authenticate` returned false) or AccessDenied on a call. */
export class OdooAuthError extends OdooError {
  constructor(message = 'Odoo authentication failed (check db, username and password/API key)') {
    super(message);
    this.name = 'OdooAuthError';
  }
}

/** Non-2xx HTTP status or non-JSON body (proxy errors, wrong URL...). */
export class OdooHttpError extends OdooError {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string) {
    super(`Odoo HTTP ${status}: ${body.slice(0, 200)}`);
    this.name = 'OdooHttpError';
    this.status = status;
    this.body = body;
  }
}

export class OdooTimeoutError extends OdooError {
  constructor(ms: number) {
    super(`Odoo request timed out after ${ms} ms`);
    this.name = 'OdooTimeoutError';
  }
}

/** Network-level failure (DNS, connection refused, reset). */
export class OdooNetworkError extends OdooError {
  constructor(cause: unknown) {
    super(`Odoo network error: ${(cause as Error)?.message ?? String(cause)}`, { cause });
    this.name = 'OdooNetworkError';
  }
}

function classify(code: number, name?: string): OdooErrorKind {
  if (code === 100) return 'session_expired';
  if (code === 404) return 'not_found';
  switch (name) {
    case 'odoo.exceptions.AccessDenied':
      return 'access_denied';
    case 'odoo.exceptions.AccessError':
      return 'access_error';
    case 'odoo.exceptions.MissingError':
      return 'missing_error';
    case 'odoo.exceptions.ValidationError':
      return 'validation_error';
    case 'odoo.exceptions.UserError':
    case 'odoo.exceptions.RedirectWarning':
      return 'user_error';
    default:
      return 'server_error';
  }
}
