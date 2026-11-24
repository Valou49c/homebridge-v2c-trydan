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

export type OccupancyValue = typeof OCCUPANCY_NOT_DETECTED | typeof OCCUPANCY_DETECTED;
export type StatusFaultValue = typeof NO_FAULT | typeof GENERAL_FAULT;

export interface HomeKitValues {
  /** "Véhicule branché" */
  vehicleConnected: OccupancyValue;
  /** "Recharge en cours" */
  charging: OccupancyValue;
  /** StatusFault, on both sensors */
  statusFault: StatusFaultValue;
}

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

/** "Recharge en cours": detected if and only if isActivelyCharging. */
export function chargingValue(state: ChargingInputs): OccupancyValue {
  return isActivelyCharging(state) ? OCCUPANCY_DETECTED : OCCUPANCY_NOT_DETECTED;
}

/** GENERAL_FAULT for Fault and Error, NO_FAULT otherwise. */
export function statusFaultValue(state: ChargeState): StatusFaultValue {
  return state === ChargeState.Fault || state === ChargeState.Error ? GENERAL_FAULT : NO_FAULT;
}

export function toHomeKitValues(state: ChargingInputs, previous: HomeKitValues | undefined): HomeKitValues {
  return {
    vehicleConnected: vehicleConnectedValue(state.chargeState, previous?.vehicleConnected),
    charging: chargingValue(state),
    statusFault: statusFaultValue(state.chargeState),
  };
}

/** Outlet "Recharge autorisée" On: charging allowed = not paused; undefined when `paused` is unknown. */
export function outletOnValue(paused: boolean | undefined): boolean | undefined {
  return paused === undefined ? undefined : !paused;
}

/** Outlet InUse: same rule as "Recharge en cours" (isActivelyCharging). */
export function outletInUseValue(state: ChargingInputs): boolean {
  return isActivelyCharging(state);
}
