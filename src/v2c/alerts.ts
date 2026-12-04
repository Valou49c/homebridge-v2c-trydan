// Transition-only alerts from fields already read in RealTimeData (read-only): clamp meter errors
// (SlaveError), charger disabled (Locked), charge states 4, 5 and 6, and the schedule (Timer). Pure, no I/O:
// returns the log lines to write; the poller prefixes them with the charger name. Never the ID, SSID or address.

import { ChargeState } from './types.js';
import type { ChargerState } from './types.js';

/** SlaveError codes that are a wait, not a failure (04 waiting Wi-Fi, 05 waiting communication): warned only after a grace delay */
export const CLAMP_GRACE_CODES: ReadonlySet<number> = new Set([4, 5]);
export const CLAMP_GRACE_MS = 60_000;

export type AlertLevel = 'info' | 'warn' | 'debug';

export interface AlertLine {
  level: AlertLevel;
  message: string;
}

export interface AlertOptions {
  /** enableHousePower (and enableEnergy): the clamp feeds the "House" sensor; clamp lines at warn/info, otherwise debug */
  clampUsed: boolean;
  /** enableControl: the disabled warning says that commands are refused */
  control: boolean;
  /**
   * enableLockControl: Locked is a command, a locked charger a normal state (ADR 0004): its transitions are logged at
   * info ("charger locked", "charger unlocked") instead of the warning
   */
  lockControl?: boolean;
  /** enableScheduleControl: the Locked line says that Charge now is refused too */
  chargeNow?: boolean;
  /** showSchedule: schedule transitions at info, otherwise debug */
  scheduleShown: boolean;
}

/** True when the reading reports a clamp meter error (SlaveError present and not 0). Absent field: false. */
export function hasClampError(state: Pick<ChargerState, 'slaveError'>): boolean {
  return state.slaveError !== undefined && state.slaveError.code !== 0;
}

const FAULT_TEXT: Partial<Record<ChargeState, string>> = {
  [ChargeState.Fault]: 'code 4, system fail or leak detected',
  [ChargeState.Error]: 'code 5, CP state E or ground fail',
  [ChargeState.VentilationRequired]: 'code 6, ventilation required',
};

/** Description of a fault charge state (4, 5, 6), undefined for the others: such a transition is logged at warn. */
export function chargeStateFault(state: ChargeState): string | undefined {
  return FAULT_TEXT[state];
}

function code2(code: number): string {
  return Number.isInteger(code) && code >= 0 && code < 10 ? `0${code}` : String(code);
}

export class AlertTracker {
  readonly #options: AlertOptions;
  /** Start of the current clamp error (any non-zero code, continuously) */
  #clampSince: number | undefined;
  /** Code of the last clamp line written during the current error */
  #clampReported: number | undefined;
  #disabled: boolean | undefined;
  #timer: boolean | undefined;

  constructor(options: AlertOptions) {
    this.#options = options;
  }

  /** Lines for a new reading taken at `at` (ms, monotonic). Absent or unexpected fields change nothing. */
  next(state: Pick<ChargerState, 'slaveError' | 'disabled' | 'timerEnabled'>, at: number): AlertLine[] {
    const lines: AlertLine[] = [];
    this.#clamp(state, at, lines);

    const { disabled } = state;
    if (disabled !== undefined) {
      const { control, lockControl, chargeNow } = this.#options;
      const names = [...(control ? ['pause', 'resume'] : []), ...(chargeNow === true ? ['Charge now'] : [])];
      const refused = names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;
      const refusedText = refused === '' ? '' : `; ${refused} commands are refused`;
      if (disabled && this.#disabled !== true) {
        lines.push(lockControl === true
          ? { level: 'info', message: `charger locked (Locked)${refusedText}` }
          : { level: 'warn', message: `charger disabled (Locked)${refusedText}` });
      } else if (!disabled && this.#disabled === true) {
        lines.push({ level: 'info', message: lockControl === true ? 'charger unlocked' : 'charger enabled again' });
      }
      this.#disabled = disabled;
    }

    const timer = state.timerEnabled;
    if (timer !== undefined) {
      if (this.#timer !== undefined && timer !== this.#timer) {
        lines.push({ level: this.#options.scheduleShown ? 'info' : 'debug', message: `charging schedule ${timer ? 'enabled' : 'disabled'} (Timer)` });
      }
      this.#timer = timer;
    }
    return lines;
  }

  #clamp(state: Pick<ChargerState, 'slaveError'>, at: number, lines: AlertLine[]): void {
    const error = state.slaveError;
    if (error === undefined) {
      return;
    }
    const { clampUsed } = this.#options;
    if (error.code === 0) {
      if (this.#clampReported !== undefined) {
        lines.push({ level: clampUsed ? 'info' : 'debug', message: 'clamp meter back to normal (SlaveError 00)' });
      }
      this.#clampSince = undefined;
      this.#clampReported = undefined;
      return;
    }
    this.#clampSince ??= at;
    const due = !CLAMP_GRACE_CODES.has(error.code) || at - this.#clampSince >= CLAMP_GRACE_MS;
    if (due && error.code !== this.#clampReported) {
      this.#clampReported = error.code;
      lines.push({
        level: clampUsed ? 'warn' : 'debug',
        message: `clamp meter error ${code2(error.code)} (${error.label})${clampUsed ? '; the house power is not shown' : ''}`,
      });
    }
  }
}
