// Normalized, transport-independent model of the charger state.
// Sources: V2C sheet "Datamanager Modbus TCP & RTU" (HTTP tab) and docs/v2c-api-observations.md.
// Personal data (charger ID, Wi-Fi SSID, IP address) is deliberately not part of this model.

/** Charge point state (IEC 61851 letters in comments). */
export enum ChargeState {
  /** 0, state A: waiting for a vehicle */
  Waiting = 'Waiting',
  /** 1, state B: vehicle connected, not charging */
  Connected = 'Connected',
  /** 2, state C: the vehicle requests energy. Not proof of delivery: it stays C while paused at 0 W (see isActivelyCharging) */
  Charging = 'Charging',
  /** 4, state F: system fail / leak detected */
  Fault = 'Fault',
  /** 5, state E: CP state E / ground fail */
  Error = 'Error',
  /** 6, state D: ventilation required */
  VentilationRequired = 'VentilationRequired',
  /** Code 3, any undocumented code, or a non-integer value */
  Unknown = 'Unknown',
}

export const CHARGE_STATE_BY_CODE: Readonly<Record<number, ChargeState>> = Object.freeze({
  0: ChargeState.Waiting,
  1: ChargeState.Connected,
  2: ChargeState.Charging,
  4: ChargeState.Fault,
  5: ChargeState.Error,
  6: ChargeState.VentilationRequired,
});

/** Documented SlaveError codes (communication with the slave meter). */
export const SLAVE_ERROR_LABELS: Readonly<Record<number, string>> = Object.freeze({
  0: 'No error',
  1: 'Communication',
  2: 'Reading',
  3: 'Slave',
  4: 'Waiting Wi-Fi',
  5: 'Waiting communication',
  6: 'Wrong IP',
  7: 'Slave not found',
  8: 'Wrong slave',
  9: 'No response',
  10: 'Clamp not connected',
});

export interface SlaveError {
  code: number;
  /** Documented label, or 'Unknown' for an undocumented code */
  label: string;
}

/** Values per phase: [L1, L2, L3]; undefined when absent or invalid. */
export type PhaseValues = readonly [number | undefined, number | undefined, number | undefined];

export interface ChargerState {
  chargeState: ChargeState;
  /** Raw ChargeState code, for logs */
  chargeStateRaw: number;

  // Measurements
  chargePowerW: number;
  chargeEnergyKWh: number | undefined;
  chargeTimeS: number | undefined;
  housePowerW: number | undefined;
  pvPowerW: number | undefined;
  gridPowerW: number | undefined;
  batteryPowerW: number | undefined;
  voltageV: PhaseValues;
  currentA: PhaseValues;
  installationVoltageV: number | undefined;

  // Settings as read (booleans: 0 -> false, 1 -> true, anything else -> undefined)
  paused: boolean | undefined;
  /** Sheet keyword `Locked`: charge point disabled */
  disabled: boolean | undefined;
  timerEnabled: boolean | undefined;
  dynamicEnabled: boolean | undefined;
  /** Sheet keyword `Intensity`: current offered to the vehicle (setpoint), distinct from `currentA` */
  setpointA: number;
  minA: number | undefined;
  maxA: number | undefined;
  logoLed: boolean | undefined;
  lightLedPercent: number | undefined;

  // Information
  firmwareVersion: string | undefined;
  slaveError: SlaveError | undefined;
  /** Raw only: codes 1 to 3 are contradictory between the sheet's tabs */
  dynamicPowerModeRaw: number | undefined;
  readyStateRaw: number | undefined;
  signalStatusRaw: number | undefined;
}

export type ParseWarningReason =
  /** Present but not of the expected type (or not a finite number) */
  | 'INVALID_VALUE'
  /** Valid type, but a value outside the documented set (e.g. a flag that is neither 0 nor 1) */
  | 'UNEXPECTED_VALUE';

/** A field-level problem that did not prevent parsing. Never contains the raw value. */
export interface ParseWarning {
  field: string;
  reason: ParseWarningReason;
}

export interface RealTimeReading {
  state: ChargerState;
  warnings: ParseWarning[];
  /**
   * Charger identifier (`ID`), kept apart from `state` and used only to derive a stable accessory
   * identity. Personal data: never log it, never put it in an error message or in accessory context.
   */
  deviceId: string | undefined;
}
