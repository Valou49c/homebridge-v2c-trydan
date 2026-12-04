import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ACTIVE_CHARGE_MIN_W, GENERAL_FAULT, LOCK_SECURED, LOCK_UNKNOWN, LOCK_UNSECURED, NO_FAULT, OCCUPANCY_DETECTED, OCCUPANCY_NOT_DETECTED,
  chargeNowValue, chargingValue, lockCurrentStateValue, isActivelyCharging, outletInUseValue, outletOnValue, scheduledValue, statusFaultValue, toHomeKitValues,
  vehicleConnectedValue,
} from '../../src/homekit/mapping.js';
import type { ChargingInputs } from '../../src/homekit/mapping.js';
import { parseRealTimeData } from '../../src/v2c/parseRealTimeData.js';
import { ChargeState } from '../../src/v2c/types.js';
import { LOCAL_RESPONSES, fixtureBody } from '../fixtures/v2c/responses.js';
import { hap } from '../helpers/homebridge.js';

const D = OCCUPANCY_DETECTED;
const N = OCCUPANCY_NOT_DETECTED;

function inputs(chargeState: ChargeState, paused: boolean | undefined, chargePowerW: number): ChargingInputs {
  return { chargeState, paused, chargePowerW };
}

describe('HomeKit mapping', () => {
  it('uses the HAP numeric constants', () => {
    assert.equal(OCCUPANCY_DETECTED, hap.Characteristic.OccupancyDetected.OCCUPANCY_DETECTED);
    assert.equal(OCCUPANCY_NOT_DETECTED, hap.Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED);
    assert.equal(NO_FAULT, hap.Characteristic.StatusFault.NO_FAULT);
    assert.equal(GENERAL_FAULT, hap.Characteristic.StatusFault.GENERAL_FAULT);
  });

  it('maps every ChargeState to both sensors and StatusFault (power delivered, not paused)', () => {
    const table: [ChargeState, number, number, number][] = [
      [ChargeState.Waiting, N, N, NO_FAULT],
      [ChargeState.Connected, D, N, NO_FAULT],
      [ChargeState.Charging, D, D, NO_FAULT],
      [ChargeState.VentilationRequired, D, N, GENERAL_FAULT],
      [ChargeState.Fault, N, N, GENERAL_FAULT],
      [ChargeState.Error, N, N, GENERAL_FAULT],
      [ChargeState.Unknown, N, N, NO_FAULT],
    ];
    for (const [state, connected, charging, fault] of table) {
      const expected = { vehicleConnected: connected, charging, statusFault: fault, scheduled: N };
      assert.deepEqual(toHomeKitValues(inputs(state, false, 6937), undefined), expected, state);
    }
  });

  it('Fault, Error and Unknown keep the last known "vehicle connected" value', () => {
    for (const state of [ChargeState.Fault, ChargeState.Error, ChargeState.Unknown]) {
      assert.equal(vehicleConnectedValue(state, OCCUPANCY_DETECTED), OCCUPANCY_DETECTED, state);
      assert.equal(vehicleConnectedValue(state, OCCUPANCY_NOT_DETECTED), OCCUPANCY_NOT_DETECTED, state);
      assert.equal(vehicleConnectedValue(state, undefined), OCCUPANCY_NOT_DETECTED, state);
    }
    const charging = toHomeKitValues(inputs(ChargeState.Charging, false, 6937), undefined);
    const fault = toHomeKitValues(inputs(ChargeState.Fault, false, 0), charging);
    assert.deepEqual(fault, { vehicleConnected: D, charging: N, statusFault: GENERAL_FAULT, scheduled: N });
    assert.deepEqual(toHomeKitValues(inputs(ChargeState.Unknown, false, 0), fault).vehicleConnected, D);
  });

  it('connected, not paused, not charging (schedule out of range) -> plugged, not charging', () => {
    const { state } = parseRealTimeData(JSON.parse(fixtureBody(LOCAL_RESPONSES.realtimeConnected)));
    assert.equal(state.paused, false);
    assert.deepEqual(toHomeKitValues(state, undefined), { vehicleConnected: D, charging: N, statusFault: NO_FAULT, scheduled: state.timerEnabled ? D : N });
  });

  it('charging is never deduced from paused alone, and never while paused', () => {
    // paused: false is not enough (state B, or state C at 0 W)
    assert.equal(chargingValue(inputs(ChargeState.Connected, false, 0)), N);
    assert.equal(chargingValue(inputs(ChargeState.Charging, false, 0)), N);
    // paused: true is never charging, whatever the state and the (not yet refreshed) power
    assert.equal(chargingValue(inputs(ChargeState.Charging, true, 6945.3)), N);
    assert.equal(chargingValue(inputs(ChargeState.Charging, false, 6945.3)), D);
    assert.equal(statusFaultValue(ChargeState.Charging), NO_FAULT);
  });

  it('a disabled charger (Locked 1) is a fault on both sensors; Locked absent or unexpected is not', () => {
    for (const state of [ChargeState.Waiting, ChargeState.Connected, ChargeState.Charging]) {
      assert.equal(statusFaultValue(state, true), GENERAL_FAULT, state);
      assert.equal(statusFaultValue(state, false), NO_FAULT, state);
      assert.equal(statusFaultValue(state, undefined), NO_FAULT, state);
    }
    const values = toHomeKitValues({ ...inputs(ChargeState.Connected, false, 0), disabled: true }, undefined);
    assert.deepEqual(values, { vehicleConnected: D, charging: N, statusFault: GENERAL_FAULT, scheduled: N });
    assert.equal(toHomeKitValues({ ...inputs(ChargeState.Connected, false, 0), disabled: false }, values).statusFault, NO_FAULT);
  });

  it('ventilation required (state D, code 6): fault, and the vehicle stays plugged in', () => {
    const values = toHomeKitValues(inputs(ChargeState.VentilationRequired, false, 0), undefined);
    assert.equal(values.statusFault, GENERAL_FAULT);
    assert.equal(values.vehicleConnected, D);
  });

  it('"Charging scheduled" follows Timer; an unexpected value keeps the last known value', () => {
    assert.equal(scheduledValue(true, undefined), D);
    assert.equal(scheduledValue(false, D), N);
    assert.equal(scheduledValue(undefined, D), D);
    assert.equal(scheduledValue(undefined, N), N);
    assert.equal(scheduledValue(undefined, undefined), N);
    const on = toHomeKitValues({ ...inputs(ChargeState.Waiting, false, 0), timerEnabled: true }, undefined);
    assert.equal(on.scheduled, D);
    assert.equal(toHomeKitValues({ ...inputs(ChargeState.Waiting, false, 0), timerEnabled: undefined }, on).scheduled, D);
  });
});

describe('isActivelyCharging (real test)', () => {
  it('threshold is 100 W', () => {
    assert.equal(ACTIVE_CHARGE_MIN_W, 100);
  });

  it('truth table', () => {
    const table: [string, ChargingInputs, boolean][] = [
      ['C, not paused, 6945.3 W (charging at 32 A)', inputs(ChargeState.Charging, false, 6945.3), true],
      ['C, not paused, 1254.55 W (start at 6 A)', inputs(ChargeState.Charging, false, 1254.55), true],
      ['C, paused, 0 W (15 s after the pause)', inputs(ChargeState.Charging, true, 0), false],
      ['C, paused, 6945.3 W (immediately after the pause, power not refreshed)', inputs(ChargeState.Charging, true, 6945.3), false],
      ['C, not paused, 0 W (immediately after the resume)', inputs(ChargeState.Charging, false, 0), false],
      ['C, not paused, 6958.43 W (20 s after the resume)', inputs(ChargeState.Charging, false, 6958.43), true],
      ['C, not paused, 99.99 W (below the threshold)', inputs(ChargeState.Charging, false, 99.99), false],
      ['C, not paused, 100 W (threshold)', inputs(ChargeState.Charging, false, 100), true],
      ['C, paused unknown, 6945.3 W (power rule decides)', inputs(ChargeState.Charging, undefined, 6945.3), true],
      ['C, paused unknown, 0 W', inputs(ChargeState.Charging, undefined, 0), false],
    ];
    for (const [label, state, expected] of table) {
      assert.equal(isActivelyCharging(state), expected, label);
      assert.equal(chargingValue(state), expected ? D : N, label);
      assert.equal(outletInUseValue(state), expected, label);
    }
  });

  it('never charging outside state C, whatever the power', () => {
    for (const state of Object.values(ChargeState).filter((value) => value !== ChargeState.Charging)) {
      for (const power of [0, 100, 6945.3]) {
        for (const paused of [false, true, undefined]) {
          assert.equal(isActivelyCharging(inputs(state, paused, power)), false, `${state} ${power} W paused=${String(paused)}`);
        }
      }
    }
  });
});

describe('HomeKit mapping: outlet', () => {
  it('On = not paused; unknown paused -> undefined', () => {
    assert.equal(outletOnValue(false), true);
    assert.equal(outletOnValue(true), false);
    assert.equal(outletOnValue(undefined), undefined);
  });

  it('OutletInUse follows isActivelyCharging, not state C alone', () => {
    assert.equal(outletInUseValue(inputs(ChargeState.Charging, false, 6937)), true);
    assert.equal(outletInUseValue(inputs(ChargeState.Charging, true, 0)), false);
    assert.equal(outletInUseValue(inputs(ChargeState.Charging, false, 0)), false);
    assert.equal(outletInUseValue(inputs(ChargeState.Connected, false, 6937)), false);
  });
});

describe('HomeKit mapping: lock and Charge now (ADR 0004)', () => {
  it('HAP constants: LockCurrentState and LockTargetState', () => {
    assert.equal(LOCK_UNSECURED, hap.Characteristic.LockCurrentState.UNSECURED);
    assert.equal(LOCK_SECURED, hap.Characteristic.LockCurrentState.SECURED);
    assert.equal(LOCK_UNKNOWN, hap.Characteristic.LockCurrentState.UNKNOWN);
    assert.equal(LOCK_UNSECURED, hap.Characteristic.LockTargetState.UNSECURED);
    assert.equal(LOCK_SECURED, hap.Characteristic.LockTargetState.SECURED);
  });

  it('Locked 1 -> SECURED, 0 -> UNSECURED, absent or unexpected -> UNKNOWN', () => {
    assert.equal(lockCurrentStateValue(true), LOCK_SECURED);
    assert.equal(lockCurrentStateValue(false), LOCK_UNSECURED);
    assert.equal(lockCurrentStateValue(undefined), LOCK_UNKNOWN);
  });

  it('Charge now On = Timer 0 (inverted); unknown Timer -> undefined', () => {
    assert.equal(chargeNowValue(false), true);
    assert.equal(chargeNowValue(true), false);
    assert.equal(chargeNowValue(undefined), undefined);
  });

  it('a voluntary lock (enableLockControl) is no fault; the charge faults still are', () => {
    assert.equal(statusFaultValue(ChargeState.Connected, true, false), NO_FAULT);
    assert.equal(statusFaultValue(ChargeState.Connected, true, true), GENERAL_FAULT);
    assert.equal(statusFaultValue(ChargeState.Fault, true, false), GENERAL_FAULT);
    assert.equal(statusFaultValue(ChargeState.VentilationRequired, false, false), GENERAL_FAULT);
  });
});
