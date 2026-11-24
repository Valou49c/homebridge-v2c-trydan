// Charging power shown on the Matter accessory "Borne" (ADR 0003). Pure functions.
//
// - Paused: 0 W. ChargePower keeps the pre-pause value for up to ~15 s after a pause (observed).
// - Otherwise the raw ChargePower, without the 100 W threshold of "Recharge en cours": this is a measurement,
//   not a state; a resumed charge showing 0 W for a few seconds is shown as 0 W.
// - Voltage and current from phase L1 only when valid (single-phase charger observed).

import type { ChargerState } from '../v2c/types.js';

/** Above this, a power reading is considered aberrant and not used (a 3-phase 32 A charger is ~22 kW). */
export const MAX_PLAUSIBLE_POWER_W = 25_000;

export type PowerInputs = Pick<ChargerState, 'paused' | 'chargePowerW' | 'voltageV' | 'currentA'>;

/** Charging power to show, in W; undefined when the reading is not plausible. */
export function displayedChargePowerW(state: PowerInputs): number | undefined {
  if (state.paused === true) {
    return 0;
  }
  const power = state.chargePowerW;
  if (!Number.isFinite(power) || power < 0 || power > MAX_PLAUSIBLE_POWER_W) {
    return undefined;
  }
  return power;
}

/** Matter ElectricalPowerMeasurement values (mW, mV, mA); null = no measurement available. */
export interface MatterPowerValues {
  activePower: number | null;
  voltage: number | null;
  activeCurrent: number | null;
}

/** Converts to Matter milli-units (rounded). */
export function milli(value: number): number {
  return Math.round(value * 1000);
}

export function matterPowerValues(state: PowerInputs): MatterPowerValues {
  const power = displayedChargePowerW(state);
  const voltage = state.voltageV[0];
  const current = state.currentA[0];
  return {
    activePower: power === undefined ? null : milli(power),
    voltage: voltage !== undefined && Number.isFinite(voltage) && voltage > 0 && voltage < 500 ? milli(voltage) : null,
    // Paused: the measured current lags like the power; 0 A shown with 0 W
    activeCurrent: state.paused === true ? 0
      : current !== undefined && Number.isFinite(current) && current >= 0 && current < 100 ? milli(current) : null,
  };
}

/** No measurement (offline or stale cache). */
export const NO_MEASUREMENT: MatterPowerValues = Object.freeze({ activePower: null, voltage: null, activeCurrent: null });
