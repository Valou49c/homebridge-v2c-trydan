// Validation of the local RealTimeData payload into a normalized ChargerState.
// Required fields (documented, needed by the MVP): ChargeState, ChargePower, Paused, Locked, Timer, Intensity.
// Other fields are optional: absent -> undefined, invalid -> undefined plus a warning. Unknown fields are ignored.

import { InvalidPayloadError } from './errors.js';
import { CHARGE_STATE_BY_CODE, ChargeState, SLAVE_ERROR_LABELS } from './types.js';
import type { ChargerState, ParseWarning, PhaseValues, RealTimeReading, SlaveError } from './types.js';

type Payload = Readonly<Record<string, unknown>>;

function isPayload(value: unknown): value is Payload {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

class Reader {
  readonly warnings: ParseWarning[] = [];

  constructor(private readonly payload: Payload) {}

  private has(field: string): boolean {
    return Object.hasOwn(this.payload, field);
  }

  /** Required finite number: throws MISSING_FIELD / INVALID_FIELD. */
  requiredNumber(field: string): number {
    if (!this.has(field)) {
      throw new InvalidPayloadError('MISSING_FIELD', field);
    }
    const value = this.payload[field];
    if (!isFiniteNumber(value)) {
      throw new InvalidPayloadError('INVALID_FIELD', field);
    }
    return value;
  }

  /** Optional finite number: absent -> undefined; invalid -> undefined + warning. */
  optionalNumber(field: string): number | undefined {
    if (!this.has(field)) {
      return undefined;
    }
    const value = this.payload[field];
    if (!isFiniteNumber(value)) {
      this.warnings.push({ field, reason: 'INVALID_VALUE' });
      return undefined;
    }
    return value;
  }

  /** Optional non-empty string. */
  optionalString(field: string): string | undefined {
    if (!this.has(field)) {
      return undefined;
    }
    const value = this.payload[field];
    if (typeof value !== 'string' || value.trim() === '') {
      this.warnings.push({ field, reason: 'INVALID_VALUE' });
      return undefined;
    }
    return value;
  }

  /** Strict flag: 0 -> false, 1 -> true, any other number -> undefined + warning. */
  flag(field: string, required: boolean): boolean | undefined {
    const value = required ? this.requiredNumber(field) : this.optionalNumber(field);
    if (value === undefined) {
      return undefined;
    }
    if (value === 0 || value === 1) {
      return value === 1;
    }
    this.warnings.push({ field, reason: 'UNEXPECTED_VALUE' });
    return undefined;
  }

  phases(prefix: string): PhaseValues {
    return [this.optionalNumber(`${prefix}_L1`), this.optionalNumber(`${prefix}_L2`), this.optionalNumber(`${prefix}_L3`)];
  }

  chargeState(): { state: ChargeState; raw: number } {
    const raw = this.requiredNumber('ChargeState');
    const state = Number.isInteger(raw) && Object.hasOwn(CHARGE_STATE_BY_CODE, raw) ? CHARGE_STATE_BY_CODE[raw] : undefined;
    if (state === undefined) {
      this.warnings.push({ field: 'ChargeState', reason: 'UNEXPECTED_VALUE' });
      return { state: ChargeState.Unknown, raw };
    }
    return { state, raw };
  }

  slaveError(): SlaveError | undefined {
    const code = this.optionalNumber('SlaveError');
    if (code === undefined) {
      return undefined;
    }
    const label = Number.isInteger(code) && Object.hasOwn(SLAVE_ERROR_LABELS, code) ? SLAVE_ERROR_LABELS[code] : undefined;
    if (label === undefined) {
      this.warnings.push({ field: 'SlaveError', reason: 'UNEXPECTED_VALUE' });
      return { code, label: 'Unknown' };
    }
    return { code, label };
  }
}

/**
 * Parses a decoded RealTimeData JSON value.
 * Throws InvalidPayloadError (NOT_AN_OBJECT, MISSING_FIELD, INVALID_FIELD) when it cannot be used.
 */
export function parseRealTimeData(payload: unknown): RealTimeReading {
  if (!isPayload(payload)) {
    throw new InvalidPayloadError('NOT_AN_OBJECT');
  }
  const r = new Reader(payload);

  // Required fields first, so that a missing one fails before any warning is collected
  const { state: chargeState, raw: chargeStateRaw } = r.chargeState();
  const chargePowerW = r.requiredNumber('ChargePower');
  const paused = r.flag('Paused', true);
  const disabled = r.flag('Locked', true);
  const timerEnabled = r.flag('Timer', true);
  const setpointA = r.requiredNumber('Intensity');

  const state: ChargerState = {
    chargeState,
    chargeStateRaw,
    chargePowerW,
    chargeEnergyKWh: r.optionalNumber('ChargeEnergy'),
    chargeTimeS: r.optionalNumber('ChargeTime'),
    housePowerW: r.optionalNumber('HousePower'),
    pvPowerW: r.optionalNumber('FVPower'),
    gridPowerW: r.optionalNumber('GridPower'),
    batteryPowerW: r.optionalNumber('BatteryPower'),
    voltageV: r.phases('VoltageMeasure'),
    currentA: r.phases('IntensityMeasure'),
    installationVoltageV: r.optionalNumber('VoltageInstallation'),
    paused,
    disabled,
    timerEnabled,
    dynamicEnabled: r.flag('Dynamic', false),
    setpointA,
    minA: r.optionalNumber('MinIntensity'),
    maxA: r.optionalNumber('MaxIntensity'),
    logoLed: r.flag('LogoLED', false),
    lightLedPercent: r.optionalNumber('LightLED'),
    firmwareVersion: r.optionalString('FirmwareVersion'),
    slaveError: r.slaveError(),
    dynamicPowerModeRaw: r.optionalNumber('DynamicPowerMode'),
    readyStateRaw: r.optionalNumber('ReadyState'),
    signalStatusRaw: r.optionalNumber('SignalStatus'),
  };

  return { state, warnings: r.warnings, deviceId: r.optionalString('ID') };
}
