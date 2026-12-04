import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { AlertTracker, CLAMP_GRACE_CODES, CLAMP_GRACE_MS, chargeStateFault, hasClampError } from '../../src/v2c/alerts.js';
import type { AlertLine, AlertOptions } from '../../src/v2c/alerts.js';
import { ChargeState, SLAVE_ERROR_LABELS } from '../../src/v2c/types.js';
import type { ChargerState } from '../../src/v2c/types.js';

type Inputs = Pick<ChargerState, 'slaveError' | 'disabled' | 'timerEnabled'>;

const OPTIONS: AlertOptions = { clampUsed: true, control: true, scheduleShown: true };

function clamp(code: number | undefined): Inputs {
  return {
    slaveError: code === undefined ? undefined : { code, label: SLAVE_ERROR_LABELS[code] ?? 'Unknown' },
    disabled: undefined, timerEnabled: undefined,
  };
}

/** Feeds `inputs` 10 s apart from t = 0; returns every line with its time. */
function run(options: AlertOptions, inputs: Inputs[], stepMs = 10_000): (AlertLine & { at: number })[] {
  const tracker = new AlertTracker(options);
  return inputs.flatMap((input, index) => tracker.next(input, index * stepMs).map((line) => ({ ...line, at: index * stepMs })));
}

describe('alerts: clamp meter (SlaveError)', () => {
  it('a blocking code: one warn at once, nothing while it lasts, one info when back to 0', () => {
    const lines = run(OPTIONS, [clamp(0), clamp(7), clamp(7), clamp(7), clamp(0), clamp(0)]);
    assert.deepEqual(lines, [
      { level: 'warn', message: 'clamp meter error 07 (Slave not found); the house power is not shown', at: 10_000 },
      { level: 'info', message: 'clamp meter back to normal (SlaveError 00)', at: 40_000 },
    ]);
  });

  it('an error at the very first reading is warned', () => {
    assert.deepEqual(run(OPTIONS, [clamp(10)]).map((line) => line.message), ['clamp meter error 10 (Clamp not connected); the house power is not shown']);
  });

  it('codes 04 and 05: warned only after 60 s of continuous error; a shorter wait logs nothing at all', () => {
    assert.deepEqual([...CLAMP_GRACE_CODES].sort(), [4, 5]);
    assert.equal(CLAMP_GRACE_MS, 60_000);
    for (const code of [4, 5]) {
      // 0 s to 50 s: in the grace delay, then back to 0: no line, not even the info
      assert.deepEqual(run(OPTIONS, [clamp(code), clamp(code), clamp(code), clamp(code), clamp(code), clamp(code), clamp(0)]), [], `code ${code}`);
      // 0 s to 60 s: warned at 60 s
      const lines = run(OPTIONS, [clamp(code), clamp(code), clamp(code), clamp(code), clamp(code), clamp(code), clamp(code), clamp(code), clamp(0)]);
      assert.deepEqual(lines.map((line) => [line.level, line.at]), [['warn', 60_000], ['info', 80_000]], `code ${code}`);
    }
  });

  it('a change of code during the error: one new warn; a grace code after a blocking one waits for the delay of the error', () => {
    const lines = run(OPTIONS, [clamp(4), clamp(7), clamp(7), clamp(4), clamp(4), clamp(4), clamp(4), clamp(4), clamp(0)]);
    assert.deepEqual(lines.map((line) => [line.level, line.message.slice(0, 20), line.at]), [
      ['warn', 'clamp meter error 07', 10_000], ['warn', 'clamp meter error 04', 60_000], ['info', 'clamp meter back to ', 80_000],
    ]);
  });

  it('an undocumented code is an error, labelled Unknown', () => {
    assert.deepEqual(run(OPTIONS, [clamp(42)]).map((line) => line.message), ['clamp meter error 42 (Unknown); the house power is not shown']);
  });

  it('without enableHousePower: the same transitions at debug level only, without the house sentence', () => {
    const lines = run({ ...OPTIONS, clampUsed: false }, [clamp(7), clamp(7), clamp(0)]);
    assert.deepEqual(lines.map((line) => [line.level, line.message]), [
      ['debug', 'clamp meter error 07 (Slave not found)'], ['debug', 'clamp meter back to normal (SlaveError 00)'],
    ]);
  });

  it('field absent (older firmware): no line, and it neither starts nor ends an error', () => {
    assert.deepEqual(run(OPTIONS, [clamp(undefined), clamp(undefined)]), []);
    const lines = run(OPTIONS, [clamp(7), clamp(undefined), clamp(7), clamp(0)]);
    assert.deepEqual(lines.map((line) => line.level), ['warn', 'info']);
    assert.equal(hasClampError(clamp(undefined)), false);
    assert.equal(hasClampError(clamp(0)), false);
    assert.equal(hasClampError(clamp(4)), true, 'the house is not shown during the grace delay either');
  });
});

describe('alerts: disabled charger (Locked)', () => {
  const locked = (disabled: boolean | undefined): Inputs => ({ slaveError: undefined, disabled, timerEnabled: undefined });

  it('warn when disabled (first reading included), info when enabled again, nothing in between', () => {
    const lines = run(OPTIONS, [locked(true), locked(true), locked(undefined), locked(false), locked(false), locked(true)]);
    assert.deepEqual(lines.map((line) => [line.level, line.message, line.at]), [
      ['warn', 'charger disabled (Locked); pause and resume commands are refused', 0],
      ['info', 'charger enabled again', 30_000],
      ['warn', 'charger disabled (Locked); pause and resume commands are refused', 50_000],
    ]);
  });

  it('enabled at the first reading: no line; without enableControl the warning does not mention commands', () => {
    assert.deepEqual(run(OPTIONS, [locked(false), locked(false)]), []);
    assert.deepEqual(run({ ...OPTIONS, control: false }, [locked(true)]).map((line) => line.message), ['charger disabled (Locked)']);
  });
});

describe('alerts: voluntary lock (enableLockControl)', () => {
  const locked = (disabled: boolean | undefined): Inputs => ({ slaveError: undefined, disabled, timerEnabled: undefined });

  it('info, not warn: "charger locked" and "charger unlocked"; the refused commands are named', () => {
    const lines = run({ ...OPTIONS, lockControl: true, chargeNow: true }, [locked(true), locked(false)]);
    assert.deepEqual(lines.map((line) => [line.level, line.message]), [
      ['info', 'charger locked (Locked); pause, resume and Charge now commands are refused'],
      ['info', 'charger unlocked'],
    ]);
    assert.deepEqual(run({ ...OPTIONS, control: false, lockControl: true }, [locked(true)]).map((line) => [line.level, line.message]),
      [['info', 'charger locked (Locked)']]);
  });

  it('without the option, Charge now is still named in the warning', () => {
    assert.deepEqual(run({ ...OPTIONS, control: false, chargeNow: true }, [locked(true)]).map((line) => [line.level, line.message]),
      [['warn', 'charger disabled (Locked); Charge now commands are refused']]);
  });
});

describe('alerts: schedule (Timer)', () => {
  const timer = (timerEnabled: boolean | undefined): Inputs => ({ slaveError: undefined, disabled: undefined, timerEnabled });

  it('transitions only (not the first reading), at info with showSchedule and at debug without', () => {
    const inputs = [timer(true), timer(true), timer(false), timer(undefined), timer(false), timer(true)];
    assert.deepEqual(run(OPTIONS, inputs).map((line) => [line.level, line.message]), [
      ['info', 'charging schedule disabled (Timer)'], ['info', 'charging schedule enabled (Timer)'],
    ]);
    assert.deepEqual(run({ ...OPTIONS, scheduleShown: false }, inputs).map((line) => line.level), ['debug', 'debug']);
  });
});

describe('alerts: fault charge states', () => {
  it('4, 5 and 6 are described; the others are not', () => {
    assert.match(chargeStateFault(ChargeState.Fault) ?? '', /code 4/);
    assert.match(chargeStateFault(ChargeState.Error) ?? '', /code 5/);
    assert.equal(chargeStateFault(ChargeState.VentilationRequired), 'code 6, ventilation required');
    for (const state of [ChargeState.Waiting, ChargeState.Connected, ChargeState.Charging, ChargeState.Unknown]) {
      assert.equal(chargeStateFault(state), undefined, state);
    }
  });
});
