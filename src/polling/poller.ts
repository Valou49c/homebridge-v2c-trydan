// One poller per charger: one request at a time, cache of the last successful reading, the next attempt one
// interval after the end of the previous one, success or failure (no backoff: local HTTP has no quota, ADR 0005),
// transition-only logging. Never throws and leaves no promise unhandled.

import { AlertTracker, chargeStateFault } from '../v2c/alerts.js';
import type { AlertOptions } from '../v2c/alerts.js';
import { describeError } from '../v2c/errors.js';
import type { ChargeState, RealTimeReading } from '../v2c/types.js';

export const STALE_AFTER_INTERVALS = 3;
/** A slow charger answering one read in two must not show "No Response" (ADR 0005) */
export const MIN_STALE_AFTER_MS = 90_000;
/** No answer for this long: one warning per outage (powered off, or a new address after a power cut) */
export const LONG_OUTAGE_MS = 30 * 60 * 1000;

export interface Scheduler {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Real timers, unref'd so that they never keep Homebridge alive at shutdown. */
export const realScheduler: Scheduler = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface PollerLogger {
  info(message: string): void;
  warn(message: string): void;
  debug(message: string): void;
}

export interface ChargerReader {
  getRealTimeData(): Promise<RealTimeReading>;
}

export interface PollerOptions {
  /** Configured charger name, used in every log line (never the ID, SSID or IP at info level) */
  name: string;
  /** Only logged at debug level */
  host: string;
  client: ChargerReader;
  intervalMs: number;
  log: PollerLogger;
  scheduler?: Scheduler;
  now?: () => number;
  /** Called after each successful reading; its exceptions are caught and logged */
  onReading?: (reading: RealTimeReading) => void;
  /** True while a pause/resume command is being applied (labels pause/resume transitions) */
  commandInProgress?: () => boolean;
  /** Origin of the command in progress or last sent: 'HomeKit' (HAP outlet) or 'Matter'; default 'HomeKit' */
  commandOrigin?: () => string;
  /** Called after each failed read attempt; its exceptions are caught and logged */
  onFailure?: () => void;
  /** True (once) when a transition to `paused` is a HomeKit command that ended unconfirmed and was applied late */
  lateCommandApplied?: (paused: boolean) => boolean;
  /** Which options the alert lines depend on (src/v2c/alerts.ts); default: none of them */
  alerts?: AlertOptions;
}

/** Where a pause/resume transition was observed. */
type ReadingOrigin = 'poll' | 'confirmation';

/**
 * Age beyond which the last successful reading is stale: HomeKit "No Response", Matter "no measurement",
 * commands refused. max(3 intervals, 90 s). The only definition of staleness (poller and platform).
 */
export function staleAfterMs(intervalMs: number): number {
  return Math.max(STALE_AFTER_INTERVALS * intervalMs, MIN_STALE_AFTER_MS);
}

export class ChargerPoller {
  readonly #options: PollerOptions;
  readonly #scheduler: Scheduler;
  readonly #now: () => number;
  #timer: unknown;
  #running = false;
  /** Incremented by start() and stop(): a request completing in another generation is ignored */
  #generation = 0;
  #reading: RealTimeReading | undefined;
  #readingAt: number | undefined;
  #online: boolean | undefined;
  /** A successful reading has been obtained at least once since construction */
  #seenOnline = false;
  /** "now offline" was logged: the last reading became stale during the current outage */
  #offlineWarned = false;
  /** Start of the current outage (first failed request), undefined while the charger answers */
  #outageSince: number | undefined;
  #outageWarned = false;
  #chargeState: ChargeState | undefined;
  /** Last known Paused value (undefined readings do not change it) */
  #paused: boolean | undefined;
  /** Readings whose request started before this time are discarded (a write happened since) */
  #discardBefore = Number.NEGATIVE_INFINITY;
  readonly #warnedFields = new Set<string>();
  readonly #alerts: AlertTracker;

  constructor(options: PollerOptions) {
    this.#options = options;
    this.#scheduler = options.scheduler ?? realScheduler;
    this.#now = options.now ?? (() => Date.now());
    this.#alerts = new AlertTracker(options.alerts ?? { clampUsed: false, control: false, scheduleShown: false });
  }

  /** Starts polling: first read immediately. */
  start(): void {
    if (this.#running) {
      return;
    }
    this.#running = true;
    this.#generation++;
    this.#schedule(0);
  }

  /** Stops polling; a request in progress is ignored when it completes. */
  stop(): void {
    this.#running = false;
    this.#generation++;
    if (this.#timer !== undefined) {
      this.#scheduler.clearTimeout(this.#timer);
      this.#timer = undefined;
    }
  }

  get running(): boolean {
    return this.#running;
  }

  /** Last successful reading (possibly stale). */
  get lastReading(): RealTimeReading | undefined {
    return this.#reading;
  }

  /** undefined before the first attempt, then whether the last attempt succeeded. */
  get online(): boolean | undefined {
    return this.#online;
  }

  /**
   * Readings whose request started before `time` are discarded when they complete: they may
   * predate a write and would overwrite its confirmed state (ADR 0002).
   */
  discardReadsStartedBefore(time: number): void {
    this.#discardBefore = Math.max(this.#discardBefore, time);
  }

  /** Injects a reading obtained elsewhere (write confirmation) into the cache, as a poll would. */
  accept(reading: RealTimeReading): void {
    this.#markOnline();
    this.#apply(reading, 'confirmation');
  }

  /** The charger answered: ends the outage, logs "online" or "back online" when due. */
  #markOnline(): void {
    const { name, log } = this.#options;
    if (this.#offlineWarned) {
      log.info(`${name}: charger back online`);
    } else if (!this.#seenOnline) {
      log.info(`${name}: charger online`);
    }
    this.#seenOnline = true;
    this.#offlineWarned = false;
    this.#online = true;
    this.#outageSince = undefined;
    this.#outageWarned = false;
  }

  /** True when a successful reading exists and is at most staleAfterMs(interval) old. */
  isFresh(): boolean {
    return this.#readingAt !== undefined && this.#now() - this.#readingAt <= staleAfterMs(this.#options.intervalMs);
  }

  #schedule(delayMs: number): void {
    if (!this.#running) {
      return;
    }
    this.#timer = this.#scheduler.setTimeout(() => {
      this.#timer = undefined;
      this.#poll().catch((error: unknown) => {
        // Defensive: #poll handles its own errors
        this.#options.log.warn(`${this.#options.name}: internal polling error (${describeError(error)})`);
        this.#schedule(this.#options.intervalMs);
      });
    }, delayMs);
  }

  async #poll(): Promise<void> {
    const { name, host, client, log, intervalMs } = this.#options;
    const started = this.#now();
    const generation = this.#generation;
    let reading: RealTimeReading;
    try {
      reading = await client.getRealTimeData();
    } catch (error) {
      if (!this.#running || generation !== this.#generation) {
        return;
      }
      const reason = describeError(error);
      if (this.#online === undefined) {
        log.info(`${name}: charger not reachable yet (${reason}), retrying`);
      } else if (this.#readingAt !== undefined && !this.#offlineWarned && !this.isFresh()) {
        // A single failed read is not an outage: warn only once HomeKit shows "No Response"
        this.#offlineWarned = true;
        log.warn(`${name}: charger unreachable, now offline (${reason})`);
      }
      this.#online = false;
      this.#outageSince ??= started;
      if (!this.#outageWarned && this.#now() - this.#outageSince >= LONG_OUTAGE_MS) {
        // Never the address (logs rule): it is in the configuration
        this.#outageWarned = true;
        log.warn(`${name}: no answer for ${LONG_OUTAGE_MS / 60_000} min at the configured address; check that the charger is powered `
          + 'and that its address has not changed (reserve it in your router)');
      }
      log.debug(`${name} (${host}): read failed (${reason}), next attempt in ${Math.round(intervalMs / 1000)} s`);
      try {
        this.#options.onFailure?.();
      } catch (callbackError) {
        log.warn(`${name}: error while updating HomeKit (${describeError(callbackError)})`);
      }
      this.#schedule(intervalMs);
      return;
    }
    if (!this.#running || generation !== this.#generation) {
      return;
    }

    this.#markOnline();

    if (started <= this.#discardBefore) {
      log.debug(`${name} (${host}): reading discarded, its request started before the last write`);
    } else {
      log.debug(`${name} (${host}): read in ${Math.round(this.#now() - started)} ms, state ${reading.state.chargeState}`);
      this.#apply(reading, 'poll');
    }
    this.#schedule(intervalMs);
  }

  #originLabel(origin: ReadingOrigin, paused: boolean): string {
    const command = this.#options.commandOrigin?.() ?? 'HomeKit';
    if (origin === 'confirmation') {
      return `confirmed ${command} command`;
    }
    if (this.#options.commandInProgress?.() === true) {
      return `during a ${command} command`;
    }
    return this.#options.lateCommandApplied?.(paused) === true ? `unconfirmed ${command} command, applied late` : 'not requested by HomeKit or Matter';
  }

  /** Caches a reading, logs state changes and new parse warnings, and notifies onReading. */
  #apply(reading: RealTimeReading, origin: ReadingOrigin): void {
    const { name, log } = this.#options;
    this.#reading = reading;
    const at = this.#now();
    this.#readingAt = at;

    const state = reading.state.chargeState;
    if (state !== this.#chargeState) {
      const line = `${name}: charge state ${this.#chargeState === undefined ? '' : `${this.#chargeState} -> `}${state}`;
      const fault = chargeStateFault(state);
      if (fault === undefined) {
        log.info(line);
      } else {
        log.warn(`${line} (${fault})`);
      }
      this.#chargeState = state;
    }
    // Pause/resume transitions only: no line for the first reading nor for an unexpected value
    const paused = reading.state.paused;
    if (paused !== undefined) {
      if (this.#paused !== undefined && paused !== this.#paused) {
        log.info(`${name}: charge ${paused ? 'paused' : 'resumed'} (${this.#originLabel(origin, paused)})`);
      }
      this.#paused = paused;
    }
    for (const alert of this.#alerts.next(reading.state, at)) {
      log[alert.level](`${name}: ${alert.message}`);
    }
    for (const warning of reading.warnings) {
      if (!this.#warnedFields.has(warning.field)) {
        this.#warnedFields.add(warning.field);
        log.warn(`${name}: unexpected value for field ${warning.field} (${warning.reason}); it is ignored`);
      }
    }
    try {
      this.#options.onReading?.(reading);
    } catch (error) {
      log.warn(`${name}: error while updating HomeKit (${describeError(error)})`);
    }
  }
}
