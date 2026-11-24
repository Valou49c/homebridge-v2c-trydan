import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { InvalidPayloadError } from '../../src/v2c/errors.js';
import { parseRealTimeData } from '../../src/v2c/parseRealTimeData.js';
import { ChargeState } from '../../src/v2c/types.js';
import { LOCAL_RESPONSES, fixtureBody } from '../fixtures/v2c/responses.js';
import type { LocalResponseFixture } from '../fixtures/v2c/responses.js';

const load = (fixture: LocalResponseFixture): Record<string, unknown> => JSON.parse(fixtureBody(fixture)) as Record<string, unknown>;
const charging = load(LOCAL_RESPONSES.realtimeCharging);

function withField(field: string, value: unknown): Record<string, unknown> {
  return { ...charging, [field]: value };
}

function without(field: string): Record<string, unknown> {
  const copy = { ...charging };
  delete copy[field];
  return copy;
}

function assertInvalid(payload: unknown, reason: string, field?: string): void {
  assert.throws(() => parseRealTimeData(payload), (error: unknown) => {
    assert.ok(error instanceof InvalidPayloadError);
    assert.equal(error.code, 'V2C_INVALID_PAYLOAD');
    assert.equal(error.reason, reason);
    assert.equal(error.field, field);
    return true;
  });
}

describe('parseRealTimeData: real fixtures', () => {
  it('disconnected -> Waiting', () => {
    const { state, warnings } = parseRealTimeData(load(LOCAL_RESPONSES.realtimeDisconnected));
    assert.deepEqual(warnings, []);
    assert.equal(state.chargeState, ChargeState.Waiting);
    assert.equal(state.chargeStateRaw, 0);
    assert.equal(state.chargePowerW, 0);
    assert.equal(state.setpointA, 0);
    assert.equal(state.timerEnabled, true);
    assert.equal(state.housePowerW, 285.45);
  });

  it('connected, schedule active -> Connected, not paused', () => {
    const { state, warnings } = parseRealTimeData(load(LOCAL_RESPONSES.realtimeConnected));
    assert.deepEqual(warnings, []);
    assert.equal(state.chargeState, ChargeState.Connected);
    assert.equal(state.paused, false);
    assert.equal(state.timerEnabled, true);
    assert.equal(state.readyStateRaw, 1);
  });

  it('charging -> Charging with the expected values', () => {
    const { state, warnings } = parseRealTimeData(charging);
    assert.deepEqual(warnings, []);
    assert.deepEqual(state, {
      chargeState: ChargeState.Charging,
      chargeStateRaw: 2,
      chargePowerW: 6937.02,
      chargeEnergyKWh: 0.01,
      chargeTimeS: 28,
      housePowerW: 6937.02,
      pvPowerW: 0,
      gridPowerW: 6937.02,
      batteryPowerW: 0,
      voltageV: [220.57, 0, 0],
      currentA: [31.25, 0, 0],
      installationVoltageV: 222,
      paused: false,
      disabled: false,
      timerEnabled: false,
      dynamicEnabled: true,
      setpointA: 32,
      minA: 6,
      maxA: 32,
      logoLed: true,
      lightLedPercent: 100,
      firmwareVersion: '2.5.1',
      slaveError: { code: 0, label: 'No error' },
      dynamicPowerModeRaw: 0,
      readyStateRaw: 0,
      signalStatusRaw: 3,
    });
  });

  it('never keeps SSID or IP; ID only apart, as deviceId', () => {
    for (const fixture of Object.values(LOCAL_RESPONSES)) {
      const payload = load(fixture);
      const reading = parseRealTimeData(payload);
      assert.equal(reading.deviceId, payload.ID);
      const serialized = JSON.stringify({ state: reading.state, warnings: reading.warnings });
      for (const field of ['ID', 'SSID', 'IP']) {
        assert.ok(!serialized.includes(String(payload[field])), `${field} value leaked`);
        assert.ok(!serialized.includes(`"${field}"`), `${field} key leaked`);
      }
      assert.ok(!JSON.stringify(reading).includes(String(payload.SSID)));
      assert.ok(!JSON.stringify(reading).includes(String(payload.IP)));
    }
  });

  it('deviceId is undefined when ID is absent or invalid, with a warning only when invalid', () => {
    const absent = parseRealTimeData(without('ID'));
    assert.equal(absent.deviceId, undefined);
    assert.deepEqual(absent.warnings, []);
    const invalid = parseRealTimeData(withField('ID', 12345));
    assert.equal(invalid.deviceId, undefined);
    assert.deepEqual(invalid.warnings, [{ field: 'ID', reason: 'INVALID_VALUE' }]);
  });
});

describe('parseRealTimeData: ChargeState codes', () => {
  it('maps every documented code', () => {
    const expected: [number, ChargeState][] = [
      [0, ChargeState.Waiting], [1, ChargeState.Connected], [2, ChargeState.Charging],
      [4, ChargeState.Fault], [5, ChargeState.Error], [6, ChargeState.VentilationRequired],
    ];
    for (const [code, state] of expected) {
      assert.equal(parseRealTimeData(withField('ChargeState', code)).state.chargeState, state);
    }
  });

  it('code 3, 99, -1 and 2.5 give Unknown with the raw value and a warning, without error', () => {
    for (const code of [3, 99, -1, 2.5]) {
      const { state, warnings } = parseRealTimeData(withField('ChargeState', code));
      assert.equal(state.chargeState, ChargeState.Unknown);
      assert.equal(state.chargeStateRaw, code);
      assert.deepEqual(warnings, [{ field: 'ChargeState', reason: 'UNEXPECTED_VALUE' }]);
    }
  });
});

describe('parseRealTimeData: required fields', () => {
  const REQUIRED = ['ChargeState', 'ChargePower', 'Paused', 'Locked', 'Timer', 'Intensity'];

  it('a missing required field throws MISSING_FIELD with its name', () => {
    for (const field of REQUIRED) {
      assertInvalid(without(field), 'MISSING_FIELD', field);
    }
  });

  it('a required field of the wrong type or not finite throws INVALID_FIELD', () => {
    for (const field of REQUIRED) {
      for (const value of ['2', null, true, NaN, Infinity, -Infinity, {}, [1]]) {
        assertInvalid(withField(field, value), 'INVALID_FIELD', field);
      }
    }
  });

  it('error messages contain the field name, never the value', () => {
    try {
      parseRealTimeData(withField('ChargePower', 'secret-looking-value'));
      assert.fail('should throw');
    } catch (error) {
      assert.ok(error instanceof InvalidPayloadError);
      assert.match(error.message, /ChargePower/);
      assert.ok(!error.message.includes('secret-looking-value'));
    }
  });

  it('a non-object payload throws NOT_AN_OBJECT', () => {
    for (const payload of [null, undefined, 42, 'text', [charging]]) {
      assertInvalid(payload, 'NOT_AN_OBJECT');
    }
  });

  it('FirmwareVersion is optional (not documented)', () => {
    const { state, warnings } = parseRealTimeData(without('FirmwareVersion'));
    assert.equal(state.firmwareVersion, undefined);
    assert.deepEqual(warnings, []);
    const invalid = parseRealTimeData(withField('FirmwareVersion', 251));
    assert.equal(invalid.state.firmwareVersion, undefined);
    assert.deepEqual(invalid.warnings, [{ field: 'FirmwareVersion', reason: 'INVALID_VALUE' }]);
  });
});

describe('parseRealTimeData: flags and optional fields', () => {
  it('Locked: 2 gives disabled undefined and a warning, without error', () => {
    const { state, warnings } = parseRealTimeData(withField('Locked', 2));
    assert.equal(state.disabled, undefined);
    assert.deepEqual(warnings, [{ field: 'Locked', reason: 'UNEXPECTED_VALUE' }]);
  });

  it('Paused: -1 gives paused undefined and a warning, without error', () => {
    const { state, warnings } = parseRealTimeData(withField('Paused', -1));
    assert.equal(state.paused, undefined);
    assert.deepEqual(warnings, [{ field: 'Paused', reason: 'UNEXPECTED_VALUE' }]);
  });

  it('warnings never contain the raw value', () => {
    const { warnings } = parseRealTimeData({ ...withField('Locked', 1234567), Dynamic: 7654321 });
    const text = JSON.stringify(warnings);
    assert.ok(!text.includes('1234567'));
    assert.ok(!text.includes('7654321'));
    for (const warning of warnings) {
      assert.deepEqual(Object.keys(warning).sort(), ['field', 'reason']);
    }
  });

  it('optional flags follow the same strict 0/1 rule', () => {
    assert.equal(parseRealTimeData(withField('Dynamic', 0)).state.dynamicEnabled, false);
    assert.equal(parseRealTimeData(withField('LogoLED', 5)).state.logoLed, undefined);
  });

  it('an absent optional field gives undefined without warning', () => {
    const { state, warnings } = parseRealTimeData(without('HousePower'));
    assert.equal(state.housePowerW, undefined);
    assert.deepEqual(warnings, []);
  });

  it('NaN or a string instead of a number in an optional field gives undefined and a warning', () => {
    const nan = parseRealTimeData(withField('HousePower', NaN));
    assert.equal(nan.state.housePowerW, undefined);
    assert.deepEqual(nan.warnings, [{ field: 'HousePower', reason: 'INVALID_VALUE' }]);
    const text = parseRealTimeData(withField('VoltageMeasure_L1', '220.57'));
    assert.deepEqual(text.state.voltageV, [undefined, 0, 0]);
    assert.deepEqual(text.warnings, [{ field: 'VoltageMeasure_L1', reason: 'INVALID_VALUE' }]);
  });

  it('unknown fields are ignored', () => {
    const { state, warnings } = parseRealTimeData({ ...charging, NewFirmwareField: 42, Another: 'x' });
    assert.deepEqual(warnings, []);
    assert.ok(!('NewFirmwareField' in state));
  });

  it('SlaveError: documented label, or Unknown with a warning', () => {
    assert.deepEqual(parseRealTimeData(withField('SlaveError', 10)).state.slaveError, { code: 10, label: 'Clamp not connected' });
    const unknown = parseRealTimeData(withField('SlaveError', 42));
    assert.deepEqual(unknown.state.slaveError, { code: 42, label: 'Unknown' });
    assert.deepEqual(unknown.warnings, [{ field: 'SlaveError', reason: 'UNEXPECTED_VALUE' }]);
  });

  it('DynamicPowerMode is kept raw only', () => {
    assert.equal(parseRealTimeData(withField('DynamicPowerMode', 3)).state.dynamicPowerModeRaw, 3);
  });

  it('a value with surprising business range does not fail (no business bounds when reading)', () => {
    const { state, warnings } = parseRealTimeData({ ...withField('ChargePower', -50), Intensity: 999 });
    assert.equal(state.chargePowerW, -50);
    assert.equal(state.setpointA, 999);
    assert.deepEqual(warnings, []);
  });
});
