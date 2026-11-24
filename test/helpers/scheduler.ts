// Simulated clock and scheduler for poller and platform tests.

import type { PauseWriter } from '../../src/control/pauseController.js';
import type { Scheduler } from '../../src/polling/poller.js';
import type { ReadOptions, WriteResult } from '../../src/v2c/localClient.js';
import { parseRealTimeData } from '../../src/v2c/parseRealTimeData.js';
import type { RealTimeReading } from '../../src/v2c/types.js';
import { LOCAL_RESPONSES, fixtureBody } from '../fixtures/v2c/responses.js';

interface Task {
  id: number;
  at: number;
  callback: () => void;
}

/** Lets pending promise chains settle (several macrotask turns). */
export async function flush(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export class FakeClock implements Scheduler {
  now = 0;
  #tasks: Task[] = [];
  #nextId = 1;
  /** Delays requested so far, in order */
  readonly delays: number[] = [];

  setTimeout(callback: () => void, delayMs: number): unknown {
    const task = { id: this.#nextId++, at: this.now + delayMs, callback };
    this.#tasks.push(task);
    this.delays.push(delayMs);
    return task.id;
  }

  clearTimeout(handle: unknown): void {
    this.#tasks = this.#tasks.filter((task) => task.id !== handle);
  }

  get pending(): number {
    return this.#tasks.length;
  }

  /** Advances the clock, running due tasks in order and letting their promises settle. */
  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    await flush();
    for (;;) {
      const due = this.#tasks.filter((task) => task.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (due === undefined) {
        break;
      }
      this.#tasks = this.#tasks.filter((task) => task !== due);
      this.now = due.at;
      due.callback();
      await flush();
    }
    this.now = target;
    await flush();
  }
}

export type Step = RealTimeReading | Error | (() => Promise<RealTimeReading>);

export const OK_WRITE: WriteResult = { status: 200, contentType: 'text/plain', bodyBytes: 2, durationMs: 30 };

/** Client returning scripted results (the last step repeats); writes are counted and answered OK. */
export class ScriptedClient implements PauseWriter {
  calls = 0;
  readonly writes: boolean[] = [];

  constructor(private readonly steps: Step[]) {}

  async setPaused(paused: boolean): Promise<WriteResult> {
    this.writes.push(paused);
    return OK_WRITE;
  }

  async getRealTimeData(): Promise<RealTimeReading> {
    const step = this.steps[Math.min(this.calls, this.steps.length - 1)];
    this.calls++;
    if (step === undefined) {
      throw new Error('no step');
    }
    if (step instanceof Error) {
      throw step;
    }
    return typeof step === 'function' ? step() : step;
  }
}

/**
 * Stateful fake charger: readings reflect its current Paused value; a write is applied after
 * `applyAfterReads` subsequent reads (0 = immediately), unless `ignoreWrites`.
 */
export class FakeCharger implements PauseWriter {
  paused: 0 | 1 = 0;
  id = 'DEVICE_1';
  chargeState = 1;
  /** ChargePower reported while not paused (paused: always 0 W) */
  chargePowerW = 0;
  applyAfterReads = 0;
  ignoreWrites = false;
  offline = false;
  readonly writes: boolean[] = [];
  reads = 0;
  freshReads = 0;
  writeError: Error | undefined;
  /** When set, HousePower = this + the reported ChargePower (HousePower includes the charge); default: the fixture value */
  houseBaseW: number | undefined;
  /** Extra or replaced RealTimeData fields (e.g. another firmware); applied before parsing */
  patch: Record<string, unknown> = {};
  /** RealTimeData fields removed before parsing (partial answer) */
  omit: string[] = [];
  #pending: { value: 0 | 1; remaining: number } | undefined;

  async setPaused(paused: boolean): Promise<WriteResult> {
    this.writes.push(paused);
    if (this.writeError !== undefined) {
      throw this.writeError;
    }
    if (!this.ignoreWrites) {
      this.#pending = { value: paused ? 1 : 0, remaining: this.applyAfterReads };
      this.#maybeApply();
    }
    return OK_WRITE;
  }

  async getRealTimeData(options?: ReadOptions): Promise<RealTimeReading> {
    this.reads++;
    if (options?.fresh === true) {
      this.freshReads++;
    }
    if (this.offline) {
      throw new Error('offline');
    }
    const reading = this.reading();
    if (this.#pending !== undefined) {
      this.#pending.remaining--;
      this.#maybeApply();
    }
    return reading;
  }

  reading(): RealTimeReading {
    const payload: Record<string, unknown> = {
      ...(JSON.parse(fixtureBody(LOCAL_RESPONSES.realtimeConnected)) as Record<string, unknown>),
      ID: this.id, Paused: this.paused, ChargeState: this.chargeState, ChargePower: this.paused === 1 ? 0 : this.chargePowerW,
      ...(this.houseBaseW === undefined ? {} : { HousePower: this.houseBaseW + (this.paused === 1 ? 0 : this.chargePowerW) }),
      ...this.patch,
    };
    for (const field of this.omit) {
      delete payload[field];
    }
    return parseRealTimeData(payload);
  }

  #maybeApply(): void {
    if (this.#pending !== undefined && this.#pending.remaining <= 0) {
      this.paused = this.#pending.value;
      this.#pending = undefined;
    }
  }
}
