// Pure mapping ChargerState -> HomeKit values (no Homebridge import, unit tested).
// Values are the HAP numeric constants (checked against hap-nodejs in the tests).

import { ChargeState } from '../v2c/types.js';
import type { ChargerState } from '../v2c/types.js';

/** Characteristic.OccupancyDetected */
export const OCCUPANCY_NOT_DETECTED = 0;
export const OCCUPANCY_DETECTED = 1;
/** Characteristic.StatusFault */
export const NO_FAULT = 0;
export const GENERAL_FAULT = 1;
/** Characteristic.LockCurrentState (JAMMED, 2, is never used) and LockTargetState */
export const LOCK_UNSECURED = 0;
export const LOCK_SECURED = 1;
export const LOCK_UNKNOWN = 3;

export type OccupancyValue = typeof OCCUPANCY_NOT_DETECTED | typeof OCCUPANCY_DETECTED;
export type StatusFaultValue = typeof NO_FAULT | typeof GENERAL_FAULT;

export interface HomeKitValues {
  /** "Vehicle plugged in" */
  vehicleConnected: OccupancyValue;
  /** "Charging" */
  charging: OccupancyValue;
  /** StatusFault, on both sensors */
  statusFault: StatusFaultValue;
  /** "Charging scheduled" (showSchedule): the charger's schedule (Timer) is enabled */
  scheduled: OccupancyValue;
}

/** The fields of the charger state that the HomeKit sensors use. */
export type SensorInputs = ChargingInputs & Partial<Pick<ChargerState, 'disabled' | 'timerEnabled'>>;

/**
 * Vehicle connected: detected for Connected, Charging and VentilationRequired, not detected for Waiting.
 * Fault, Error and Unknown keep the last known value (not detected if none).
 */
export function vehicleConnectedValue(state: ChargeState, previous: OccupancyValue | undefined): OccupancyValue {
  switch (state) {
  case ChargeState.Connected:
  case ChargeState.Charging:
  case ChargeState.VentilationRequired:
    return OCCUPANCY_DETECTED;
  case ChargeState.Waiting:
    return OCCUPANCY_NOT_DETECTED;
  case ChargeState.Fault:
  case ChargeState.Error:
  case ChargeState.Unknown:
    return previous ?? OCCUPANCY_NOT_DETECTED;
  }
}

/**
 * Minimum charge power to consider that energy is really delivered. Excludes the 0 W observed in
 * state C while paused and just after a resume (real test), and stays far below the
 * lowest power observed while charging (1255 W at 6 A, single-phase).
 */
export const ACTIVE_CHARGE_MIN_W = 100;

/** The fields of the charger state that decide "actively charging". */
export type ChargingInputs = Pick<ChargerState, 'chargeState' | 'paused' | 'chargePowerW'>;

/**
 * True if and only if energy is being delivered: state C (the vehicle requests energy) AND not
 * paused AND at least ACTIVE_CHARGE_MIN_W. State C alone is not enough: it stays C while paused at
 * 0 W. `paused` undefined (unexpected value) is not taken as a pause: the power rule decides.
 * `paused: false` alone is not enough either (schedule, ramp-up after a resume).
 */
export function isActivelyCharging(state: ChargingInputs): boolean {
  return state.chargeState === ChargeState.Charging && state.paused !== true && state.chargePowerW >= ACTIVE_CHARGE_MIN_W;
}

/** "Charging": detected if and only if isActivelyCharging. */
export function chargingValue(state: ChargingInputs): OccupancyValue {
  return isActivelyCharging(state) ? OCCUPANCY_DETECTED : OCCUPANCY_NOT_DETECTED;
}

/**
 * GENERAL_FAULT for Fault (4), Error (5) and VentilationRequired (6), and while the charger is disabled (`Locked` 1)
 * unless `lockIsFault` is false (enableLockControl: a charger locked on purpose from its lock tile is no fault,
 * ADR 0004). NO_FAULT otherwise; `disabled` undefined (absent or unexpected value) is no fault.
 */
export function statusFaultValue(state: ChargeState, disabled?: boolean, lockIsFault = true): StatusFaultValue {
  const fault = state === ChargeState.Fault || state === ChargeState.Error || state === ChargeState.VentilationRequired;
  return fault || (lockIsFault && disabled === true) ? GENERAL_FAULT : NO_FAULT;
}

/** "Charging scheduled": detected while Timer is 1; an unexpected value keeps the last known value (not detected if none). */
export function scheduledValue(timerEnabled: boolean | undefined, previous: OccupancyValue | undefined): OccupancyValue {
  if (timerEnabled === undefined) {
    return previous ?? OCCUPANCY_NOT_DETECTED;
  }
  return timerEnabled ? OCCUPANCY_DETECTED : OCCUPANCY_NOT_DETECTED;
}

export function toHomeKitValues(state: SensorInputs, previous: HomeKitValues | undefined, lockIsFault = true): HomeKitValues {
  return {
    vehicleConnected: vehicleConnectedValue(state.chargeState, previous?.vehicleConnected),
    charging: chargingValue(state),
    statusFault: statusFaultValue(state.chargeState, state.disabled, lockIsFault),
    scheduled: scheduledValue(state.timerEnabled, previous?.scheduled),
  };
}

/** Outlet "Charging allowed" On: charging allowed = not paused; undefined when `paused` is unknown. */
export function outletOnValue(paused: boolean | undefined): boolean | undefined {
  return paused === undefined ? undefined : !paused;
}

/** Outlet InUse: same rule as "Charging" (isActivelyCharging). */
export function outletInUseValue(state: ChargingInputs): boolean {
  return isActivelyCharging(state);
}

/** LockCurrentState: SECURED while Locked is 1, UNSECURED while 0, UNKNOWN for an absent or unexpected value. */
export function lockCurrentStateValue(disabled: boolean | undefined): typeof LOCK_UNSECURED | typeof LOCK_SECURED | typeof LOCK_UNKNOWN {
  return disabled === undefined ? LOCK_UNKNOWN : disabled ? LOCK_SECURED : LOCK_UNSECURED;
}

/** "Charge now" On: Timer 0 (the charger does not wait for the schedule); undefined when `timerEnabled` is unknown. */
export function chargeNowValue(timerEnabled: boolean | undefined): boolean | undefined {
  return timerEnabled === undefined ? undefined : !timerEnabled;
}
