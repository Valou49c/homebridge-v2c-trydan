// Command flow of one controllable charger (ADR 0002, ADR 0004; PauseController until 0.6.0): pause and resume
// (Paused), lock and unlock (Locked), Charge now on and off (Timer 0 and 1). Only HomeKit onSet and the Matter
// handlers call it: never polling, startup, cache restoration nor configuration changes. Each command is enabled by
// its own option (enableControl, enableLockControl, enableScheduleControl); a command not enabled is refused.
//
// 1. Refuse when busy (one command at a time per charger, whatever the keyword: write or its verification in
//    progress), without a fresh reading (staleAfterMs, as the tiles: OFFLINE when the last read failed, otherwise
//    STALE; ADR 0005) or < 5 s after the last write (any keyword). Pause, resume and Charge now are also refused
//    while the charger is disabled (Locked 1); the lock itself never is.
// 2. Same value as the cache: nothing is sent, unless the last read failed (the cache may be up to 90 s old: the
//    idempotent write is sent anyway).
// 3. One write; onSet waits for its answer only. Error: refused, nothing retried.
// 4. Background read-back (immediate, then up to 3 reads 2 s apart). Confirmed: cache and HomeKit
//    updated. Not confirmed: HomeKit shows the value really read. Never retried.
// Charge now never writes Paused, and pause/resume never write Timer.

import { confirmFlag } from '../v2c/confirmPaused.js';
import type { ConfirmableFlag } from '../v2c/confirmPaused.js';
import { describeError } from '../v2c/errors.js';
import type { ReadOptions, WriteResult } from '../v2c/localClient.js';
import type { RealTimeReading } from '../v2c/types.js';
import type { PollerLogger } from '../polling/poller.js';

export const MIN_WRITE_INTERVAL_MS = 5000;

/** Where a command comes from, for the logs: a HAP service or a Matter accessory. */
export interface CommandSource {
  origin: 'HomeKit' | 'Matter';
  /** Name of the control in the Home app */
  control: string;
}

export const HOMEKIT_SOURCE: CommandSource = Object.freeze({ origin: 'HomeKit', control: 'Charging allowed' });
/** A command not confirmed (or whose write failed) may still be applied late by the charger: window to recognize it */
export const LATE_APPLICATION_WINDOW_MS = 60_000;

/** pause: Paused (enableControl); lock: Locked (enableLockControl); chargeNow: Timer, inverted (enableScheduleControl) */
export type CommandKind = 'pause' | 'lock' | 'chargeNow';

export type ControlRefusalReason = 'OFFLINE' | 'STALE' | 'BUSY' | 'DISABLED' | 'RATE_LIMITED' | 'NOT_ENABLED' | 'WRITE_FAILED';

const REFUSAL_TEXT: Record<Exclude<ControlRefusalReason, 'WRITE_FAILED'>, string> = {
  OFFLINE: 'charger offline',
  STALE: 'no recent reading',
  BUSY: 'a previous command is still being applied',
  DISABLED: 'charger disabled',
  RATE_LIMITED: `less than ${MIN_WRITE_INTERVAL_MS / 1000} s since the previous command`,
  NOT_ENABLED: 'command not enabled',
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

/** The client as seen by the controller; setLocked and setTimer are needed only for the commands that use them. */
export interface CommandWriter extends PauseWriter {
  setLocked?(locked: boolean): Promise<WriteResult>;
  setTimer?(enabled: boolean): Promise<WriteResult>;
}

/** The subset of ChargerPoller used here. */
export interface PollerView {
  readonly online: boolean | undefined;
  readonly lastReading: RealTimeReading | undefined;
  isFresh(): boolean;
  discardReadsStartedBefore(time: number): void;
  accept(reading: RealTimeReading): void;
}

/** What the accessory does around a pause or resume (see ChargerAccessory). */
export interface OutletDisplay {
  /** Keep showing the requested value while the command is applied (poll results do not override it) */
  holdOutletOn(on: boolean): void;
  /** Stop holding; with `pushCached`, show the cached value now (otherwise the next reading does) */
  releaseOutletOn(pushCached: boolean): void;
}

/** What a lock or Charge now tile does around its command; `on` is the tile's value (locked, Charge now on). */
export interface CommandDisplay {
  hold(on: boolean): void;
  release(pushCached: boolean): void;
}

export interface CommandControllerOptions {
  name: string;
  host: string;
  client: CommandWriter;
  poller: PollerView;
  log: PollerLogger;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Enabled commands (default: pause only, i.e. enableControl) */
  commands?: ReadonlySet<CommandKind>;
  /** Read-back timing, overridable for tests */
  confirmIntervalMs?: number;
}

interface CommandSpec {
  flag: ConfirmableFlag;
  /** Verb of a command setting the flag to `value` */
  verb(value: boolean): string;
  /** "already ..." */
  done(value: boolean): string;
  /** Cached value, for the debug line of a request */
  cached(value: boolean): string;
  /** State read back, for a non-confirmation */
  state(value: boolean | undefined): string;
}

const SPECS: Readonly<Record<CommandKind, CommandSpec>> = {
  pause: {
    flag: 'paused',
    verb: (paused) => (paused ? 'pause' : 'resume'),
    done: (paused) => (paused ? 'paused' : 'resumed'),
    cached: (paused) => (paused ? 'paused' : 'not paused'),
    state: (paused) => `charge is ${paused === undefined ? 'in an unknown state' : paused ? 'paused' : 'not paused'}`,
  },
  lock: {
    flag: 'disabled',
    verb: (locked) => (locked ? 'lock' : 'unlock'),
    done: (locked) => (locked ? 'locked' : 'unlocked'),
    cached: (locked) => (locked ? 'locked' : 'unlocked'),
    state: (locked) => `charger is ${locked === undefined ? 'in an unknown lock state' : locked ? 'locked' : 'unlocked'}`,
  },
  chargeNow: {
    flag: 'timerEnabled',
    verb: (timer) => `Charge now ${timer ? 'off' : 'on'}`,
    done: (timer) => (timer ? 'waiting for the schedule' : 'set to charge now'),
    cached: (timer) => (timer ? 'Timer 1' : 'Timer 0'),
    state: (timer) => (timer === undefined ? 'Timer is in an unknown state' : `Timer is ${timer ? '1, waiting for the schedule' : '0, charge now'}`),
  },
};

interface Pending {
  kind: CommandKind;
  /** Flag value written (paused, locked, timerEnabled) */
  value: boolean;
}

export class CommandController {
  readonly #options: CommandControllerOptions;
  readonly #commands: ReadonlySet<CommandKind>;
  #busy = false;
  /** Command being applied (write or verification), while busy */
  #pending: Pending | undefined;
  /** Last command sent */
  #lastCommand: Pending | undefined;
  #lastWriteAt: number | undefined;
  /** Origin of the last pause/resume sent (labels the pause/resume transitions) */
  #lastOrigin: CommandSource['origin'] = 'HomeKit';
  /** Last pause/resume that ended without confirmation (write failed or not confirmed), and when */
  #unconfirmed: { paused: boolean; at: number } | undefined;
  /** Settles when the background verification ends (tests) */
  #verification: Promise<void> = Promise.resolve();

  constructor(options: CommandControllerOptions) {
    this.#options = options;
    this.#commands = options.commands ?? new Set<CommandKind>(['pause']);
  }

  get busy(): boolean {
    return this.#busy;
  }

  /** Origin of the pause/resume in progress, or of the last one sent. */
  get commandOrigin(): CommandSource['origin'] {
    return this.#lastOrigin;
  }

  /** True when this command is enabled for the charger. */
  enabled(kind: CommandKind): boolean {
    return this.#commands.has(kind);
  }

  /**
   * True, once, when the charger now shows the value of the last pause/resume that ended without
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
   * The outlet asked On (resume) or Off (pause).
   * Resolves once the write is answered with 2xx (verification continues in the background),
   * or immediately when nothing needs to be sent. Rejects with ControlRefusedError.
   */
  requestOn(on: boolean, display: OutletDisplay, source: CommandSource = HOMEKIT_SOURCE): Promise<void> {
    return this.#request('pause', !on, {
      hold: (paused) => display.holdOutletOn(!paused),
      release: (pushCached) => display.releaseOutletOn(pushCached),
    }, source, `"${source.control}" to ${on ? 'on' : 'off'}`);
  }

  /** The lock tile asked locked (Locked 1) or unlocked (Locked 0). Same contract as requestOn. */
  requestLock(locked: boolean, display: CommandDisplay, source: CommandSource): Promise<void> {
    return this.#request('lock', locked, display, source, `"${source.control}" to ${locked ? 'locked' : 'unlocked'}`);
  }

  /** The Charge now tile asked on (Timer 0) or off (Timer 1). Same contract as requestOn. */
  requestChargeNow(on: boolean, display: CommandDisplay, source: CommandSource): Promise<void> {
    return this.#request('chargeNow', !on, {
      hold: (timer) => display.hold(!timer),
      release: (pushCached) => display.release(pushCached),
    }, source, `"${source.control}" to ${on ? 'on' : 'off'}`);
  }

  /** `value`: the flag value to write (paused, locked, timerEnabled); `display.hold` receives it too. */
  async #request(kind: CommandKind, value: boolean, display: CommandDisplay, source: CommandSource, what: string): Promise<void> {
    const { name, host, poller, log, now } = this.#options;
    const spec = SPECS[kind];
    const verb = spec.verb(value);
    const by = `by ${source.origin}`;
    const cached = poller.lastReading?.state[spec.flag];
    log.debug(`${name}: ${source.origin} set ${what} `
      + `(cached: ${cached === undefined ? 'unknown' : spec.cached(cached)}${this.#busy ? ', command in progress' : ''})`);

    if (!this.#commands.has(kind)) {
      log.warn(`${name}: ${verb} requested ${by} refused (${REFUSAL_TEXT.NOT_ENABLED})`);
      throw new ControlRefusedError('NOT_ENABLED');
    }

    // The Home app may send the same set several times for one tap (3 in 1 s observed):
    // same value as the command in progress, or as the one just applied (< 5 s, cache already there)
    const same = (command: Pending | undefined) => command !== undefined && command.kind === kind && command.value === value;
    const recentSame = same(this.#lastCommand) && this.#lastWriteAt !== undefined && now() - this.#lastWriteAt < MIN_WRITE_INTERVAL_MS;
    if ((this.#busy && same(this.#pending)) || (!this.#busy && recentSame && cached === value)) {
      log.debug(`${name}: ${verb} requested ${by} again while it is being applied: accepted, nothing sent`);
      return;
    }

    const refusal = this.#refusal(kind, value);
    if (refusal === 'NONE') {
      log.info(`${name}: ${verb} requested ${by}: already ${spec.done(value)}, nothing sent`);
      return;
    }
    if (refusal !== undefined) {
      log.warn(`${name}: ${verb} requested ${by} refused (${REFUSAL_TEXT[refusal]})`);
      throw new ControlRefusedError(refusal);
    }

    const command: Pending = { kind, value };
    this.#busy = true;
    this.#pending = command;
    this.#lastCommand = command;
    const sentAt = now();
    this.#lastWriteAt = sentAt;
    if (kind === 'pause') {
      this.#unconfirmed = undefined;
      this.#lastOrigin = source.origin;
    }
    log.info(`${name}: ${verb} requested ${by}`);
    display.hold(value);
    poller.discardReadsStartedBefore(sentAt);

    let result: WriteResult;
    try {
      result = await this.#write(kind, value);
    } catch (error) {
      this.#busy = false;
      this.#pending = undefined;
      if (kind === 'pause') {
        // The charger may have applied it anyway (answer lost)
        this.#unconfirmed = { paused: value, at: now() };
      }
      display.release(true);
      log.warn(`${name}: ${verb} failed (${describeError(error)}); not retried`);
      throw new ControlRefusedError('WRITE_FAILED');
    }
    log.debug(`${name} (${host}): write answered HTTP ${result.status} in ${result.durationMs} ms `
      + `(Content-Type ${result.contentType ?? 'none'}, ${result.bodyBytes} bytes)`);

    this.#verification = this.#verify(command, verb, sentAt, display).catch((error: unknown) => {
      // Defensive: #verify handles its own errors
      this.#busy = false;
      this.#pending = undefined;
      display.release(true);
      log.warn(`${name}: ${verb} verification error (${describeError(error)})`);
    });
  }

  /** The single write of each command: Charge now never writes Paused, pause/resume never write Timer. */
  #write(kind: CommandKind, value: boolean): Promise<WriteResult> {
    const { client } = this.#options;
    switch (kind) {
    case 'pause':
      return client.setPaused(value);
    case 'lock':
      return client.setLocked === undefined ? Promise.reject(new TypeError('setLocked unavailable')) : client.setLocked(value);
    case 'chargeNow':
      return client.setTimer === undefined ? Promise.reject(new TypeError('setTimer unavailable')) : client.setTimer(value);
    }
  }

  /** undefined: allowed; 'NONE': nothing to do; otherwise the refusal reason. */
  #refusal(kind: CommandKind, value: boolean): Exclude<ControlRefusalReason, 'WRITE_FAILED' | 'NOT_ENABLED'> | 'NONE' | undefined {
    const { poller, now } = this.#options;
    if (this.#busy) {
      return 'BUSY';
    }
    // Same rule as the tiles (ADR 0005): a fresh reading is enough, even if the last read attempt failed
    if (!poller.isFresh()) {
      return poller.online === false ? 'OFFLINE' : 'STALE';
    }
    const state = poller.lastReading?.state;
    // Pause, resume and Charge now: never written on a disabled charger; the lock itself is (ADR 0004)
    if (kind !== 'lock' && state?.disabled === true) {
      return 'DISABLED';
    }
    // After a failed read the cached value may be up to 90 s old: write anyway (idempotent) rather than conclude
    if (poller.online === true && state?.[SPECS[kind].flag] === value) {
      return 'NONE';
    }
    if (this.#lastWriteAt !== undefined && now() - this.#lastWriteAt < MIN_WRITE_INTERVAL_MS) {
      return 'RATE_LIMITED';
    }
    return undefined;
  }

  async #verify(command: Pending, verb: string, sentAt: number, display: CommandDisplay): Promise<void> {
    const { name, host, client, poller, log, now, sleep } = this.#options;
    const spec = SPECS[command.kind];
    const result = await confirmFlag(() => client.getRealTimeData({ fresh: true }), spec.flag, command.value, {
      sleep,
      intervalMs: this.#options.confirmIntervalMs,
    });
    this.#busy = false;
    this.#pending = undefined;
    log.debug(`${name} (${host}): verification ${result.confirmed ? 'confirmed' : 'not confirmed'} after `
      + `${result.attempts} read(s) in ${Math.round(now() - sentAt)} ms`);

    if (result.lastReading !== undefined) {
      // A reading taken after the write: the real state, shown whether it confirms or not
      display.release(false);
      poller.accept(result.lastReading);
    } else {
      display.release(true);
    }

    if (!result.confirmed && command.kind === 'pause') {
      this.#unconfirmed = { paused: command.value, at: now() };
    }
    if (result.confirmed) {
      log.info(`${name}: ${verb} confirmed`);
    } else if (result.lastReading === undefined) {
      log.warn(`${name}: ${verb} not confirmed: the charger could not be read back (${describeError(result.lastError)}); not retried`);
    } else {
      log.warn(`${name}: ${verb} not confirmed after ${result.attempts} read(s) `
        + `(${spec.state(result.lastReading.state[spec.flag])}); not retried`);
    }
  }
}
