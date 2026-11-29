// Pause/resume flow of one controllable charger (ADR 0002). Only HomeKit onSet calls it:
// never polling, startup, cache restoration nor configuration changes.
//
// 1. Refuse when offline, stale, busy (write or its verification in progress), the charger disabled (Locked 1: the
//    effect of a Paused write then was never tested) or < 5 s after the last write.
// 2. Same value as the cache: nothing is sent.
// 3. One write; onSet waits for its answer only. Error: refused, nothing retried.
// 4. Background read-back (immediate, then up to 3 reads 2 s apart). Confirmed: cache and HomeKit
//    updated. Not confirmed: HomeKit shows the value really read. Never retried.

import { confirmPaused } from '../v2c/confirmPaused.js';
import { describeError } from '../v2c/errors.js';
import type { ReadOptions, WriteResult } from '../v2c/localClient.js';
import type { RealTimeReading } from '../v2c/types.js';
import type { PollerLogger } from '../polling/poller.js';

export const MIN_WRITE_INTERVAL_MS = 5000;

/** Where a command comes from, for the logs: the HAP outlet or the Matter outlet. */
export interface CommandSource {
  origin: 'HomeKit' | 'Matter';
  /** Name of the control in the Home app */
  control: string;
}

export const HOMEKIT_SOURCE: CommandSource = Object.freeze({ origin: 'HomeKit', control: 'Charging allowed' });
/** A command not confirmed (or whose write failed) may still be applied late by the charger: window to recognize it */
export const LATE_APPLICATION_WINDOW_MS = 60_000;

export type ControlRefusalReason = 'OFFLINE' | 'STALE' | 'BUSY' | 'DISABLED' | 'RATE_LIMITED' | 'WRITE_FAILED';

const REFUSAL_TEXT: Record<Exclude<ControlRefusalReason, 'WRITE_FAILED'>, string> = {
  OFFLINE: 'charger offline',
  STALE: 'no recent reading',
  BUSY: 'a previous command is still being applied',
  DISABLED: 'charger disabled',
  RATE_LIMITED: `less than ${MIN_WRITE_INTERVAL_MS / 1000} s since the previous command`,
};

/** The command was not sent, or the write itself failed. HomeKit gets "No Response". */
export class ControlRefusedError extends Error {
  constructor(readonly reason: ControlRefusalReason) {
    super(`Command refused: ${reason}`);
    this.name = 'ControlRefusedError';
  }
}

export interface PauseWriter {
  setPaused(paused: boolean): Promise<WriteResult>;
  getRealTimeData(options?: ReadOptions): Promise<RealTimeReading>;
}

/** The subset of ChargerPoller used here. */
export interface PollerView {
  readonly online: boolean | undefined;
  readonly lastReading: RealTimeReading | undefined;
  isFresh(): boolean;
  discardReadsStartedBefore(time: number): void;
  accept(reading: RealTimeReading): void;
}

/** What the accessory does around a command (see ChargerAccessory). */
export interface OutletDisplay {
  /** Keep showing the requested value while the command is applied (poll results do not override it) */
  holdOutletOn(on: boolean): void;
  /** Stop holding; with `pushCached`, show the cached value now (otherwise the next reading does) */
  releaseOutletOn(pushCached: boolean): void;
}

export interface PauseControllerOptions {
  name: string;
  host: string;
  client: PauseWriter;
  poller: PollerView;
  log: PollerLogger;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Read-back timing, overridable for tests */
  confirmIntervalMs?: number;
}

export class PauseController {
  readonly #options: PauseControllerOptions;
  #busy = false;
  /** Paused value of the command being applied (write or verification), while busy */
  #pendingPaused: boolean | undefined;
  /** Paused value of the last command sent */
  #lastCommandPaused: boolean | undefined;
  #lastWriteAt: number | undefined;
  /** Origin of the last command sent (labels the pause/resume transitions) */
  #lastOrigin: CommandSource['origin'] = 'HomeKit';
  /** Last command that ended without confirmation (write failed or not confirmed), and when */
  #unconfirmed: { paused: boolean; at: number } | undefined;
  /** Settles when the background verification ends (tests) */
  #verification: Promise<void> = Promise.resolve();

  constructor(options: PauseControllerOptions) {
    this.#options = options;
  }

  get busy(): boolean {
    return this.#busy;
  }

  /** Origin of the command in progress, or of the last one sent. */
  get commandOrigin(): CommandSource['origin'] {
    return this.#lastOrigin;
  }

  /**
   * True, once, when the charger now shows the value of the last command that ended without
   * confirmation, within LATE_APPLICATION_WINDOW_MS: the charger applied it late (e.g. it restarted
   * during the write or its verification). Used to label the pause/resume transition.
   */
  takeLateApplication(paused: boolean): boolean {
    const unconfirmed = this.#unconfirmed;
    if (unconfirmed === undefined) {
      return false;
    }
    this.#unconfirmed = undefined;
    return unconfirmed.paused === paused && this.#options.now() - unconfirmed.at <= LATE_APPLICATION_WINDOW_MS;
  }

  /** Resolves when the current background verification, if any, is over. */
  whenIdle(): Promise<void> {
    return this.#verification;
  }

  /**
   * HomeKit asked for the outlet On (resume) or Off (pause).
   * Resolves once the write is answered with 2xx (verification continues in the background),
   * or immediately when nothing needs to be sent. Rejects with ControlRefusedError.
   */
  async requestOn(on: boolean, display: OutletDisplay, source: CommandSource = HOMEKIT_SOURCE): Promise<void> {
    const { name, host, client, poller, log, now } = this.#options;
    const paused = !on;
    const verb = paused ? 'pause' : 'resume';
    const by = `by ${source.origin}`;
    const cached = poller.lastReading?.state.paused;
    const cachedText = cached === undefined ? 'unknown' : cached ? 'paused' : 'not paused';
    log.debug(`${name}: ${source.origin} set "${source.control}" to ${on ? 'on' : 'off'} `
      + `(cached: ${cachedText}${this.#busy ? ', command in progress' : ''})`);

    // The Home app may send the same set several times for one tap (3 in 1 s observed):
    // same value as the command in progress, or as the one just applied (< 5 s, cache already there)
    const recentSame = this.#lastCommandPaused === paused && this.#lastWriteAt !== undefined
      && now() - this.#lastWriteAt < MIN_WRITE_INTERVAL_MS;
    if ((this.#busy && this.#pendingPaused === paused) || (!this.#busy && recentSame && cached === paused)) {
      log.debug(`${name}: ${verb} requested ${by} again while it is being applied: accepted, nothing sent`);
      return;
    }

    const refusal = this.#refusal(paused);
    if (refusal === 'NONE') {
      log.info(`${name}: ${verb} requested ${by}: already ${paused ? 'paused' : 'resumed'}, nothing sent`);
      return;
    }
    if (refusal !== undefined) {
      log.warn(`${name}: ${verb} requested ${by} refused (${REFUSAL_TEXT[refusal]})`);
      throw new ControlRefusedError(refusal);
    }

    this.#busy = true;
    this.#pendingPaused = paused;
    this.#lastCommandPaused = paused;
    const sentAt = now();
    this.#lastWriteAt = sentAt;
    this.#unconfirmed = undefined;
    this.#lastOrigin = source.origin;
    log.info(`${name}: ${verb} requested ${by}`);
    display.holdOutletOn(on);
    poller.discardReadsStartedBefore(sentAt);

    let result: WriteResult;
    try {
      result = await client.setPaused(paused);
    } catch (error) {
      this.#busy = false;
      this.#pendingPaused = undefined;
      // The charger may have applied it anyway (answer lost)
      this.#unconfirmed = { paused, at: now() };
      display.releaseOutletOn(true);
      log.warn(`${name}: ${verb} failed (${describeError(error)}); not retried`);
      throw new ControlRefusedError('WRITE_FAILED');
    }
    log.debug(`${name} (${host}): write answered HTTP ${result.status} in ${result.durationMs} ms `
      + `(Content-Type ${result.contentType ?? 'none'}, ${result.bodyBytes} bytes)`);

    this.#verification = this.#verify(paused, verb, sentAt, display).catch((error: unknown) => {
      // Defensive: #verify handles its own errors
      this.#busy = false;
      this.#pendingPaused = undefined;
      display.releaseOutletOn(true);
      log.warn(`${name}: ${verb} verification error (${describeError(error)})`);
    });
  }

  /** undefined: allowed; 'NONE': nothing to do; otherwise the refusal reason. */
  #refusal(paused: boolean): Exclude<ControlRefusalReason, 'WRITE_FAILED'> | 'NONE' | undefined {
    const { poller, now } = this.#options;
    if (this.#busy) {
      return 'BUSY';
    }
    if (poller.online !== true) {
      return 'OFFLINE';
    }
    if (!poller.isFresh()) {
      return 'STALE';
    }
    if (poller.lastReading?.state.disabled === true) {
      return 'DISABLED';
    }
    if (poller.lastReading?.state.paused === paused) {
      return 'NONE';
    }
    if (this.#lastWriteAt !== undefined && now() - this.#lastWriteAt < MIN_WRITE_INTERVAL_MS) {
      return 'RATE_LIMITED';
    }
    return undefined;
  }

  async #verify(paused: boolean, verb: string, sentAt: number, display: OutletDisplay): Promise<void> {
    const { name, host, client, poller, log, now, sleep } = this.#options;
    const result = await confirmPaused(() => client.getRealTimeData({ fresh: true }), paused, {
      sleep,
      intervalMs: this.#options.confirmIntervalMs,
    });
    this.#busy = false;
    this.#pendingPaused = undefined;
    log.debug(`${name} (${host}): verification ${result.confirmed ? 'confirmed' : 'not confirmed'} after `
      + `${result.attempts} read(s) in ${Math.round(now() - sentAt)} ms`);

    if (result.lastReading !== undefined) {
      // A reading taken after the write: the real state, shown whether it confirms or not
      display.releaseOutletOn(false);
      poller.accept(result.lastReading);
    } else {
      display.releaseOutletOn(true);
    }

    if (!result.confirmed) {
      this.#unconfirmed = { paused, at: now() };
    }
    if (result.confirmed) {
      log.info(`${name}: ${verb} confirmed`);
    } else if (result.lastReading === undefined) {
      log.warn(`${name}: ${verb} not confirmed: the charger could not be read back (${describeError(result.lastError)}); not retried`);
    } else {
      const actual = result.lastReading.state.paused;
      log.warn(`${name}: ${verb} not confirmed after ${result.attempts} read(s) `
        + `(charge is ${actual === undefined ? 'in an unknown state' : actual ? 'paused' : 'not paused'}); not retried`);
    }
  }
}
