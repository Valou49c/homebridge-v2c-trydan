// Debug trace of every pause/resume request received from HomeKit (HAP onSet) or Matter (OnOff handlers):
// wall-clock time with milliseconds, command, result and duration, plus a hashed connection tag for HAP.
// Used to measure how the Home app re-sends refused requests. Debug level only; never an IP address.

import { createHash } from 'node:crypto';

import { ControlRefusedError } from './commandController.js';

export type CommandOrigin = 'HomeKit' | 'Matter';

export interface CommandTraceLogger {
  debug(message: string): void;
}

/** Short, stable tag of a connection identifier (HAP session ID): SHA-256, 8 hex characters. */
export function connectionTag(sessionId: unknown): string | undefined {
  if (typeof sessionId !== 'string' || sessionId === '') {
    return undefined;
  }
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 8);
}

/** Local wall-clock time HH:MM:SS.mmm. */
export function clockText(ms: number): string {
  const d = new Date(ms);
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** Result text of a request: accepted, refused (reason), or failed. */
export function resultText(error: unknown): string {
  if (error === undefined) {
    return 'accepted';
  }
  if (error instanceof ControlRefusedError) {
    return `refused (${error.reason})`;
  }
  const reason = typeof error === 'object' && error !== null && 'reason' in error ? error.reason : undefined;
  return typeof reason === 'string' ? `refused (${reason})` : 'failed';
}

export interface TraceOptions {
  log: CommandTraceLogger;
  name: string;
  origin: CommandOrigin;
  /** Wall clock in ms (injectable for tests) */
  wallClock?: () => number;
}

/**
 * Runs `request` and logs one debug line when it settles, whatever the result. The request's
 * outcome (value or error) is passed through unchanged.
 */
export async function traced<T>(options: TraceOptions, command: string, connection: string | undefined, request: () => Promise<T>): Promise<T> {
  const wallClock = options.wallClock ?? (() => Date.now());
  const started = wallClock();
  let error: unknown;
  try {
    return await request();
  } catch (caught) {
    error = caught ?? new Error('unknown');
    throw caught;
  } finally {
    const conn = connection === undefined ? '' : ` [conn ${connection}]`;
    options.log.debug(`${options.name}: ${options.origin} ${command} received at ${clockText(started)}${conn}: `
      + `${resultText(error)} in ${Math.max(0, Math.round(wallClock() - started))} ms`);
  }
}
