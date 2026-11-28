// Typed errors of the V2C client. Messages never contain the host, payload values or secrets:
// only field names, HTTP status codes and system error codes.

export type V2cErrorCode = 'V2C_TIMEOUT' | 'V2C_NETWORK' | 'V2C_HTTP_STATUS' | 'V2C_INVALID_PAYLOAD' | 'V2C_CONFIG' | 'V2C_WRITE_DISABLED';

export abstract class V2cError extends Error {
  abstract readonly code: V2cErrorCode;
}

/** The request or the body read exceeded the timeout. */
export class TimeoutError extends V2cError {
  readonly code = 'V2C_TIMEOUT';

  constructor(readonly timeoutMs: number) {
    super(`Request timed out after ${timeoutMs} ms`);
    this.name = 'TimeoutError';
  }
}

/** Connection refused, host unreachable, connection reset, redirect refused... */
export class NetworkError extends V2cError {
  readonly code = 'V2C_NETWORK';

  /** System error code of the cause when available (e.g. ECONNREFUSED), never its message */
  constructor(readonly causeCode?: string) {
    super(`Network error${causeCode === undefined ? '' : ` (${causeCode})`}`);
    this.name = 'NetworkError';
  }
}

/** The charger answered with a status outside 2xx. */
export class HttpStatusError extends V2cError {
  readonly code = 'V2C_HTTP_STATUS';

  constructor(readonly status: number) {
    super(`Unexpected HTTP status ${status}`);
    this.name = 'HttpStatusError';
  }
}

export type InvalidPayloadReason =
  | 'EMPTY_BODY'
  | 'BODY_TOO_LARGE'
  | 'INVALID_JSON'
  | 'NOT_AN_OBJECT'
  | 'MISSING_FIELD'
  | 'INVALID_FIELD';

export type ConfigErrorReason = 'MISSING' | 'INVALID_TYPE' | 'INVALID_HOST' | 'DUPLICATE_HOST' | 'OUT_OF_RANGE' | 'UNSUPPORTED_VALUE';

/** A problem in the plugin configuration. Never contains the value entered by the user. */
export class V2cConfigError extends V2cError {
  readonly code = 'V2C_CONFIG';

  /** `field` is a path such as `chargers[1].host` */
  constructor(readonly field: string, readonly reason: ConfigErrorReason) {
    super(`Invalid configuration: ${field} (${reason})`);
    this.name = 'V2cConfigError';
  }
}

/** Short, log-safe description of any error: stable fields of V2C errors, the class name otherwise. */
export function describeError(error: unknown): string {
  if (error instanceof TimeoutError) {
    return `${error.code} after ${error.timeoutMs} ms`;
  }
  if (error instanceof NetworkError) {
    return error.causeCode === undefined ? error.code : `${error.code} ${error.causeCode}`;
  }
  if (error instanceof HttpStatusError) {
    return `${error.code} ${error.status}`;
  }
  if (error instanceof InvalidPayloadError) {
    return `${error.code} ${error.reason}${error.field === undefined ? '' : ` ${error.field}`}`;
  }
  if (error instanceof V2cError) {
    return error.code;
  }
  return error instanceof Error ? `unexpected ${error.name}` : 'unexpected error';
}

/** The body is unusable: empty, too large, not JSON, or a required field is missing or invalid. */
export class InvalidPayloadError extends V2cError {
  readonly code = 'V2C_INVALID_PAYLOAD';

  constructor(readonly reason: InvalidPayloadReason, readonly field?: string) {
    super(`Invalid payload: ${reason}${field === undefined ? '' : ` (${field})`}`);
    this.name = 'InvalidPayloadError';
  }
}

/** A write was attempted on a client built without allowWrites (enableControl off). */
export class WriteDisabledError extends V2cError {
  readonly code = 'V2C_WRITE_DISABLED';

  constructor() {
    super('Writes are disabled for this charger (enableControl is off)');
    this.name = 'WriteDisabledError';
  }
}
