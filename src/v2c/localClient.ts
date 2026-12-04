// Client of the Trydan local HTTP API (ADR 0001, ADR 0002, ADR 0004). It logs nothing and does not depend
// on Homebridge: it returns data or typed errors. Two kinds of request only:
// - read: GET http://<host>/RealTimeData
// - write (only when constructed with allowWrites): the allowlisted keywords and values below.
// setLocked and setTimer exist for the supervised real test only: the plugin never calls them while ADR 0004 is
// not accepted (enforced by test/v2c/guard.test.ts). The plugin's only write is setPaused.

import { HttpStatusError, InvalidPayloadError, NetworkError, TimeoutError, V2cError, WriteDisabledError } from './errors.js';
import { parseRealTimeData } from './parseRealTimeData.js';
import type { RealTimeReading } from './types.js';

/** Reads and writes. 8 s: a slow charger often answers in 3 to 5 s (ADR 0005); below HAP's 9 s onSet limit */
export const DEFAULT_TIMEOUT_MS = 8000;
export const MAX_BODY_BYTES = 64 * 1024;
const REALTIME_PATH = '/RealTimeData';
// The only write path prefix allowed in src/ (enforced by test/v2c/guard.test.ts)
const WRITE_PREFIX = '/write/';

/**
 * Hard-coded, frozen allowlist of writable keywords and values (ADR 0002, ADR 0004).
 * Paused 0 (resume) or 1 (pause); Locked 0 (enabled) or 1 (disabled); Timer 0 (schedule off) or 1 (schedule on).
 */
export const WRITE_ALLOWLIST = Object.freeze({
  Paused: Object.freeze([0, 1] as const),
  Locked: Object.freeze([0, 1] as const),
  Timer: Object.freeze([0, 1] as const),
});

type WritableKeyword = keyof typeof WRITE_ALLOWLIST;

export interface LocalV2cClientOptions {
  /** IPv4 address or simple host name (letters, digits, '-', '.'), or 127.0.0.1:<port>; no scheme, path or credentials */
  host: string;
  timeoutMs?: number;
  /** Writes are refused unless explicitly enabled (enableControl) */
  allowWrites?: boolean;
  /** Injectable for tests */
  fetch?: typeof fetch;
  /** Milliseconds, monotonic; injectable for tests */
  now?: () => number;
}

export interface ReadOptions {
  /** Send a new request instead of sharing the one in progress (read-back after a write) */
  fresh?: boolean;
}

/** Summary of a write response. The body itself is never returned. */
export interface WriteResult {
  status: number;
  contentType: string | null;
  bodyBytes: number;
  durationMs: number;
}

const IPV4_OCTET = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
/** Development only (fake charger, scripts/fake-charger.mjs): a port is accepted for 127.0.0.1 and nothing else */
const LOOPBACK_WITH_PORT = /^127\.0\.0\.1:([1-9]\d{0,4})$/;

/**
 * Accepts an IPv4 address or a simple host name, and `127.0.0.1:<port>` (development fake charger).
 * Rejects anything else, including scheme, path, query, fragment, credentials, spaces, a port on any
 * other address, IPv6 and the empty string.
 */
export function isValidHost(host: string): boolean {
  if (typeof host !== 'string' || host.length === 0 || host.length > 253) {
    return false;
  }
  const loopback = LOOPBACK_WITH_PORT.exec(host);
  if (loopback !== null) {
    return Number(loopback[1]) <= 65535;
  }
  const labels = host.split('.');
  if (labels.every((label) => /^\d+$/.test(label))) {
    // All-numeric: must be a dotted-quad IPv4 address
    return labels.length === 4 && labels.every((label) => IPV4_OCTET.test(label));
  }
  return labels.every((label) => HOST_LABEL.test(label));
}

function errorName(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'name' in error && typeof error.name === 'string' ? error.name : undefined;
}

function causeCode(error: unknown): string | undefined {
  const cause: unknown = typeof error === 'object' && error !== null && 'cause' in error ? error.cause : undefined;
  if (typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string') {
    return cause.code;
  }
  return undefined;
}

export class LocalV2cClient {
  readonly timeoutMs: number;
  readonly allowWrites: boolean;
  readonly #host: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #inFlight: Promise<RealTimeReading> | undefined;

  constructor(options: LocalV2cClientOptions) {
    if (!isValidHost(options.host)) {
      // The value is not echoed: it may be anything the user typed
      throw new TypeError('Invalid charger host: expected an IPv4 address or a simple host name');
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError('Invalid timeout: expected a positive integer number of milliseconds');
    }
    this.timeoutMs = timeoutMs;
    this.allowWrites = options.allowWrites === true;
    this.#host = options.host;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? (() => performance.now());
  }

  /**
   * Reads GET /RealTimeData once. Concurrent calls share the request in progress, unless
   * `fresh` is set (a new request, not shared).
   * Rejects with TimeoutError, NetworkError, HttpStatusError or InvalidPayloadError.
   */
  getRealTimeData(options: ReadOptions = {}): Promise<RealTimeReading> {
    if (options.fresh === true) {
      return this.#read();
    }
    if (this.#inFlight === undefined) {
      this.#inFlight = this.#read().finally(() => {
        this.#inFlight = undefined;
      });
    }
    return this.#inFlight;
  }

  /**
   * Pauses (true) or resumes (false) the charge: GET WRITE_PREFIX + "Paused=1" or "Paused=0".
   * One request, no deduplication, no retry. A 2xx answer does NOT prove that the charger applied
   * it: confirm by reading RealTimeData (see confirmPaused).
   * Rejects with WriteDisabledError, TimeoutError, NetworkError, HttpStatusError or InvalidPayloadError (BODY_TOO_LARGE).
   */
  setPaused(paused: boolean): Promise<WriteResult> {
    if (typeof paused !== 'boolean') {
      return Promise.reject(new TypeError('paused must be a boolean'));
    }
    return this.#write('Paused', paused ? 1 : 0);
  }

  /**
   * Disables (true) or enables (false) the charger: GET WRITE_PREFIX + "Locked=1" or "Locked=0" (ADR 0004).
   * Supervised real test only: never called by the plugin while ADR 0004 is not accepted. Same contract as
   * setPaused: one request, no retry, confirm by reading RealTimeData (confirmFlag 'disabled').
   */
  setLocked(locked: boolean): Promise<WriteResult> {
    if (typeof locked !== 'boolean') {
      return Promise.reject(new TypeError('locked must be a boolean'));
    }
    return this.#write('Locked', locked ? 1 : 0);
  }

  /**
   * Enables (true) or disables (false) the charging schedule: GET WRITE_PREFIX + "Timer=1" or "Timer=0" (ADR 0004).
   * Supervised real test only: never called by the plugin while ADR 0004 is not accepted. Same contract as
   * setPaused: one request, no retry, confirm by reading RealTimeData (confirmFlag 'timerEnabled').
   */
  setTimer(enabled: boolean): Promise<WriteResult> {
    if (typeof enabled !== 'boolean') {
      return Promise.reject(new TypeError('enabled must be a boolean'));
    }
    return this.#write('Timer', enabled ? 1 : 0);
  }

  async #write(keyword: WritableKeyword, value: number): Promise<WriteResult> {
    if (!this.allowWrites) {
      throw new WriteDisabledError();
    }
    const allowed: readonly number[] = WRITE_ALLOWLIST[keyword];
    if (!Object.hasOwn(WRITE_ALLOWLIST, keyword) || !allowed.includes(value)) {
      throw new TypeError('Write not in the allowlist');
    }
    const started = this.#now();
    const response = await this.#request(`http://${this.#host}${WRITE_PREFIX}${keyword}=${value}`, '*/*');
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpStatusError(response.status);
    }
    const { bytes } = await this.#body(response);
    return {
      status: response.status,
      contentType: response.headers.get('content-type'),
      bodyBytes: bytes,
      durationMs: Math.round(this.#now() - started),
    };
  }

  async #read(): Promise<RealTimeReading> {
    const response = await this.#request(`http://${this.#host}${REALTIME_PATH}`, 'application/json');
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpStatusError(response.status);
    }
    const { text } = await this.#body(response);
    if (text.trim() === '') {
      throw new InvalidPayloadError('EMPTY_BODY');
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new InvalidPayloadError('INVALID_JSON');
    }
    return parseRealTimeData(json);
  }

  async #request(url: string, accept: string): Promise<Response> {
    try {
      return await this.#fetch(url, {
        method: 'GET',
        redirect: 'error',
        headers: { accept },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw this.#transportError(error);
    }
  }

  async #body(response: Response): Promise<{ text: string; bytes: number }> {
    try {
      return await this.#readBoundedText(response);
    } catch (error) {
      throw error instanceof V2cError ? error : this.#transportError(error);
    }
  }

  /** Reads the body as UTF-8 without ever holding more than MAX_BODY_BYTES. */
  async #readBoundedText(response: Response): Promise<{ text: string; bytes: number }> {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new InvalidPayloadError('BODY_TOO_LARGE');
    }
    if (response.body === null) {
      return { text: '', bytes: 0 };
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new InvalidPayloadError('BODY_TOO_LARGE');
      }
      text += decoder.decode(value, { stream: true });
    }
    return { text: text + decoder.decode(), bytes };
  }

  #transportError(error: unknown): V2cError {
    const name = errorName(error);
    if (name === 'TimeoutError' || name === 'AbortError') {
      return new TimeoutError(this.timeoutMs);
    }
    return new NetworkError(causeCode(error));
  }
}
