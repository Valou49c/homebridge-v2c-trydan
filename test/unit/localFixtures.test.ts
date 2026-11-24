import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { isActivelyCharging } from '../../src/homekit/mapping.js';
import { parseRealTimeData } from '../../src/v2c/parseRealTimeData.js';
import { LOCAL_RESPONSES, fixtureBody } from '../fixtures/v2c/responses.js';
import type { LocalResponseFixture } from '../fixtures/v2c/responses.js';

describe('Local RealTimeData fixture', () => {
  const realtime = JSON.parse(fixtureBody(LOCAL_RESPONSES.realtimeDisconnected)) as Record<string, unknown>;

  // Keyword table of the V2C sheet, HTTP tab (last review 14/07/26)
  const DOCUMENTED = [
    'ChargeState', 'ChargePower', 'VoltageInstallation', 'ChargeEnergy', 'ChargeMode', 'SlaveError', 'ChargeTime',
    'HousePower', 'FVPower', 'Paused', 'Locked', 'Timer', 'Intensity', 'Dynamic', 'MinIntensity', 'MaxIntensity',
    'PauseDynamic', 'LightLED', 'LogoLED', 'DynamicPowerMode', 'IntensityMeasure_L1', 'IntensityMeasure_L2',
    'IntensityMeasure_L3', 'VoltageMeasure_L1', 'VoltageMeasure_L2', 'VoltageMeasure_L3', 'ContractedPower',
  ];

  it('has numeric values, except identifiers and the firmware version', () => {
    const strings = Object.entries(realtime).filter(([, value]) => typeof value !== 'number').map(([key]) => key).sort();
    assert.deepEqual(strings, ['FirmwareVersion', 'ID', 'IP', 'SSID']);
    assert.equal(Object.keys(realtime).length, 35);
  });

  it('contains every documented keyword, with a disconnected vehicle', () => {
    for (const keyword of DOCUMENTED) {
      assert.ok(keyword in realtime, keyword);
    }
    assert.equal(realtime.ChargeState, 0);
    assert.equal(realtime.FirmwareVersion, '2.5.1');
  });

  const load = (fixture: LocalResponseFixture) => JSON.parse(fixtureBody(fixture)) as Record<string, number | string>;
  const states = {
    disconnected: load(LOCAL_RESPONSES.realtimeDisconnected),
    connected: load(LOCAL_RESPONSES.realtimeConnected),
    charging: load(LOCAL_RESPONSES.realtimeCharging),
  };

  it('every capture has the same 35 fields, numeric except identifiers and firmware', () => {
    const keys = Object.keys(states.disconnected).sort();
    for (const [name, capture] of Object.entries(states)) {
      assert.deepEqual(Object.keys(capture).sort(), keys, name);
      const strings = Object.entries(capture).filter(([, value]) => typeof value !== 'number').map(([key]) => key).sort();
      assert.deepEqual(strings, ['FirmwareVersion', 'ID', 'IP', 'SSID'], name);
    }
  });

  it('ChargeState follows the documented enumeration: 0 disconnected, 1 connected, 2 charging', () => {
    assert.equal(states.disconnected.ChargeState, 0);
    assert.equal(states.connected.ChargeState, 1);
    assert.equal(states.charging.ChargeState, 2);
  });

  it('ReadyState is 1 only when connected without charging (hypothesis)', () => {
    assert.deepEqual([states.disconnected.ReadyState, states.connected.ReadyState, states.charging.ReadyState], [0, 1, 0]);
  });

  it('charging is not deduced from Paused: connected with Paused 0 and a schedule does not charge', () => {
    assert.equal(states.connected.Paused, 0);
    assert.equal(states.connected.Timer, 1);
    assert.equal(states.connected.ChargePower, 0);
    assert.equal(states.charging.Paused, 0);
  });

  it('Intensity is the offered setpoint, IntensityMeasure_L* the measured current', () => {
    assert.equal(states.connected.Intensity, 0);
    assert.equal(states.charging.Intensity, 32);
    assert.equal(states.charging.IntensityMeasure_L1, 31.25);
    assert.notEqual(states.charging.Intensity, states.charging.IntensityMeasure_L1);
  });

  it('ChargePower is about VoltageMeasure_L1 x IntensityMeasure_L1 (W, V, A), single-phase', () => {
    const c = states.charging;
    const computed = Number(c.VoltageMeasure_L1) * Number(c.IntensityMeasure_L1);
    assert.ok(Math.abs(Number(c.ChargePower) / computed - 1) < 0.02, `${c.ChargePower} vs ${computed}`);
    assert.equal(c.ChargeMode, 0);
    for (const field of ['IntensityMeasure_L2', 'IntensityMeasure_L3', 'VoltageMeasure_L2', 'VoltageMeasure_L3']) {
      assert.equal(c[field], 0, field);
    }
  });

  it('HousePower includes the charging power', () => {
    assert.ok(Number(states.charging.HousePower) >= Number(states.charging.ChargePower));
  });

  it('the connected and charging captures record application/json', () => {
    assert.equal(LOCAL_RESPONSES.realtimeConnected.contentType, 'application/json');
    assert.equal(LOCAL_RESPONSES.realtimeCharging.contentType, 'application/json');
  });

  it('is described as a GET /RealTimeData with an unrecorded Content-Type', () => {
    const fixture: LocalResponseFixture = LOCAL_RESPONSES.realtimeDisconnected;
    assert.equal(LOCAL_RESPONSES.realtimeDisconnected.path, '/RealTimeData');
    assert.equal(LOCAL_RESPONSES.realtimeDisconnected.method, 'GET');
    assert.equal(LOCAL_RESPONSES.realtimeDisconnected.status, 200);
    assert.equal(fixture.contentType, undefined);
  });
});

describe('Derived local fixtures (real write test, not raw captures)', () => {
  const load = (fixture: LocalResponseFixture) => JSON.parse(fixtureBody(fixture)) as Record<string, number | string>;
  const paused = load(LOCAL_RESPONSES.realtimePaused);
  const resumed = load(LOCAL_RESPONSES.realtimeResumedRamping);
  const base = load(LOCAL_RESPONSES.realtimeCharging);

  it('are flagged as derived', () => {
    assert.equal(LOCAL_RESPONSES.realtimePaused.source, 'derived');
    assert.equal(LOCAL_RESPONSES.realtimeResumedRamping.source, 'derived');
  });

  it('have the same keys and tokens as the charging capture they derive from', () => {
    for (const fixture of [paused, resumed]) {
      assert.deepEqual(Object.keys(fixture), Object.keys(base));
      for (const field of ['ID', 'SSID', 'IP', 'ChargeMode', 'PauseDynamic', 'ContractedPower']) {
        assert.equal(fixture[field], base[field], field);
      }
      assert.equal(fixture.FirmwareVersion, '2.5.2');
    }
  });

  it('paused: state C, Paused 1, 0 W, setpoint 0 A, ReadyState 1', () => {
    assert.deepEqual([paused.ChargeState, paused.Paused, paused.ChargePower, paused.Intensity, paused.IntensityMeasure_L1, paused.ReadyState, paused.Timer],
      [2, 1, 0, 0, 0, 1, 0]);
  });

  it('resumed-ramping: same as paused except the observed differences', () => {
    const differences = Object.keys(paused).filter((key) => paused[key] !== resumed[key]).sort();
    assert.deepEqual(differences, ['ChargeTime', 'GridPower', 'HousePower', 'Intensity', 'Paused', 'VoltageMeasure_L1']);
    assert.deepEqual([resumed.Paused, resumed.Intensity, resumed.ChargePower, resumed.ReadyState], [0, 32, 0, 1]);
  });
});

describe('Derived local fixtures through the parser and the charging rule', () => {
  it('paused and resumed-ramping parse without warning and are both "not actively charging"', () => {
    for (const [fixture, paused] of [[LOCAL_RESPONSES.realtimePaused, true], [LOCAL_RESPONSES.realtimeResumedRamping, false]] as const) {
      const { state, warnings } = parseRealTimeData(JSON.parse(fixtureBody(fixture)));
      assert.deepEqual(warnings, []);
      assert.equal(state.chargeState, 'Charging', 'state C');
      assert.equal(state.paused, paused);
      assert.equal(state.chargePowerW, 0);
      assert.equal(isActivelyCharging(state), false);
    }
    assert.equal(isActivelyCharging(parseRealTimeData(JSON.parse(fixtureBody(LOCAL_RESPONSES.realtimeCharging))).state), true);
  });
});
