// Read-back confirmation of a Paused write (ADR 0002): a 2xx write answer does not prove that the
// charger applied it; only a RealTimeData reading showing the expected value does.
// Shared by the plugin (pause controller) and the supervised test script.

import type { RealTimeReading } from './types.js';

/** One immediate read, then up to 3 more reads 2 s apart. */
export const CONFIRM_EXTRA_READS = 3;
export const CONFIRM_INTERVAL_MS = 2000;

export interface ConfirmOptions {
  extraReads?: number;
  intervalMs?: number;
  /** Injectable for tests; default: a plain (ref'd) timer */
  sleep?: (ms: number) => Promise<void>;
}

export interface ConfirmResult {
  confirmed: boolean;
  /** Successful reads performed (failed reads are not counted) */
  reads: number;
  /** Read attempts, successful or not */
  attempts: number;
  /** Last successful reading, confirming or not */
  lastReading: RealTimeReading | undefined;
  /** Last read error, if any */
  lastError: unknown;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Reads RealTimeData until `paused` equals `expected`: immediately, then up to `extraReads` times
 * every `intervalMs`. Never writes, never throws: read errors count as attempts.
 */
export async function confirmPaused(
  read: () => Promise<RealTimeReading>,
  expected: boolean,
  options: ConfirmOptions = {},
): Promise<ConfirmResult> {
  const extraReads = options.extraReads ?? CONFIRM_EXTRA_READS;
  const intervalMs = options.intervalMs ?? CONFIRM_INTERVAL_MS;
  const sleep = options.sleep ?? defaultSleep;
  const result: ConfirmResult = { confirmed: false, reads: 0, attempts: 0, lastReading: undefined, lastError: undefined };

  for (let i = 0; i <= extraReads; i++) {
    if (i > 0) {
      await sleep(intervalMs);
    }
    result.attempts++;
    try {
      const reading = await read();
      result.reads++;
      result.lastReading = reading;
      if (reading.state.paused === expected) {
        result.confirmed = true;
        return result;
      }
    } catch (error) {
      result.lastError = error;
    }
  }
  return result;
}
