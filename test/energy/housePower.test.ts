import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CHARGE_STEP_W, HOUSE_HOLD_MS, HOUSE_POWER_STRATEGY, HouseSmoother, housePowerW, matterHouseValues,
} from '../../src/energy/housePower.js';
import type { SmootherInput } from '../../src/energy/housePower.js';
import { ChargeState } from '../../src/v2c/types.js';

describe('house power formula (subtract, confirmed by a reading during a charge)', () => {
  it('the shipped strategy is subtract', () => {
    assert.equal(HOUSE_POWER_STRATEGY, 'subtract');
  });

  it('subtract: HousePower - ChargePower, never below 0; direct: HousePower as is', () => {
    assert.equal(housePowerW({ housePowerW: 7400, chargePowerW: 6945 }, 'subtract'), 455);
    assert.equal(housePowerW({ housePowerW: 6946, chargePowerW: 6945 }, 'subtract'), 1, 'capture during a charge');
    assert.equal(housePowerW({ housePowerW: 6937.02, chargePowerW: 6937.02 }, 'subtract'), 0);
    assert.equal(housePowerW({ housePowerW: 400, chargePowerW: 6945 }, 'subtract'), 0, 'clamped at 0');
    assert.equal(housePowerW({ housePowerW: 939.5, chargePowerW: 0 }, 'subtract'), 939.5, 'no charge: HousePower = GridPower observed');
    assert.equal(housePowerW({ housePowerW: 6946, chargePowerW: 6945 }, 'direct'), 6946);
    assert.equal(housePowerW({ housePowerW: 407, chargePowerW: 0 }), 407, 'default strategy');
  });

  it('missing or invalid values: undefined', () => {
    for (const strategy of ['subtract', 'direct'] as const) {
      for (const house of [undefined, Number.NaN, -1, 25_001, Number.POSITIVE_INFINITY]) {
        assert.equal(housePowerW({ housePowerW: house, chargePowerW: 0 }, strategy), undefined, `${strategy} ${String(house)}`);
      }
    }
    assert.equal(housePowerW({ housePowerW: 500, chargePowerW: Number.NaN }, 'subtract'), undefined);
    assert.equal(housePowerW({ housePowerW: 500, chargePowerW: 30_000 }, 'subtract'), undefined);
    assert.equal(housePowerW({ housePowerW: 500, chargePowerW: Number.NaN }, 'direct'), 500, 'direct ignores ChargePower');
  });

  it('Matter values: power only, in mW; null without a measurement', () => {
    assert.deepEqual(matterHouseValues(455.5), { activePower: 455_500, voltage: null, activeCurrent: null });
    assert.deepEqual(matterHouseValues(undefined), { activePower: null, voltage: null, activeCurrent: null });
  });
});

describe('HouseSmoother', () => {
  const C = ChargeState.Charging;

  /** Readings every 10 s: [paused, chargeState, ChargePower, HousePower] -> smoothed value (subtract) */
  function run(series: ReadonlyArray<readonly [boolean, ChargeState, number, number | undefined]>, step = 10_000): Array<number | undefined> {
    const smoother = new HouseSmoother();
    return series.map(([paused, chargeState, chargePowerW, housePower], index) => {
      const input: SmootherInput = {
        at: index * step, paused, chargeState, chargePowerW, houseW: housePowerW({ housePowerW: housePower, chargePowerW }),
      };
      return smoother.next(input);
    });
  }

  it('pause: the 6738 W "house" while ChargePower has dropped and HousePower not yet is never shown', () => {
    const shown = run([
      [false, C, 6945, 7400], // 455 W
      [true, C, 6945, 7400], // paused, ChargePower not refreshed yet: window starts
      [true, C, 0, 6738], // ChargePower dropped first: 6738 W raw, window restarts (step)
      [true, C, 0, 6738], // still inside the window
      [true, C, 0, 470], // 20 s after the last transition: the current value
      [true, C, 0, 470],
    ]);
    assert.deepEqual(shown, [455, 455, 455, 455, 470, 470]);
  });

  it('resume with a ramp: steps over 1000 W keep restarting the window; the house value stays stable', () => {
    // HousePower follows ChargePower 5 s late (fake charger): raw house values swing during the ramp
    const shown = run([
      [true, C, 0, 480],
      [false, C, 0, 480], // resume: 0 W for 5 s
      [false, C, 1800, 480], // ramp: ChargePower up, HousePower not yet (raw 0, clamped)
      [false, C, 5400, 3480], // raw 0
      [false, C, 7200, 6600], // step 1800 W: window restarts; raw 0
      [false, C, 7200, 7680], // raw 480, still in the window
      [false, C, 7200, 7680],
      [false, C, 7200, 7690], // outside the window: the current value
    ]);
    assert.deepEqual(shown, [480, 480, 480, 480, 480, 480, 480, 490]);
  });

  it('a real change of the house during the window is shown when the window ends, at most 20 s late', () => {
    const shown = run([
      [false, C, 7200, 7600], // 400
      [true, C, 7200, 9600], // pause + kettle (2000 W) at the same time
      [true, C, 0, 2400], // window restarts
      [true, C, 0, 2400],
      [true, C, 0, 2400], // 20 s after the last transition: shown
      [true, C, 0, 2400],
    ]);
    assert.deepEqual(shown, [400, 400, 400, 400, 2400, 2400]);
  });

  it('a change of the house alone (no charge transition) is shown at once', () => {
    assert.deepEqual(run([[false, C, 7200, 7600], [false, C, 7200, 9600], [false, C, 7150, 9550]]), [400, 2400, 2400]);
  });

  it(`a ChargePower change of at most ${CHARGE_STEP_W} W is not a transition; a ChargeState change is`, () => {
    assert.deepEqual(run([[false, C, 7200, 7600], [false, C, 6200, 6800]]), [400, 600]);
    assert.deepEqual(run([[false, ChargeState.Connected, 0, 500], [false, C, 0, 900]]), [500, 500]);
  });

  it('an out-of-range value keeps the last stable value for at most 20 s, then no measurement', () => {
    const shown = run([[false, C, 0, 500], [false, C, 0, 99_999], [false, C, 0, undefined], [false, C, 0, 99_999], [false, C, 0, 600]]);
    assert.deepEqual(shown, [500, 500, 500, undefined, 600]);
  });

  it('first reading inside a transition: shown as is; reset() starts from scratch', () => {
    const smoother = new HouseSmoother();
    const reading = (at: number, paused: boolean, houseW: number): SmootherInput => ({ at, paused, chargeState: C, chargePowerW: 0, houseW });
    assert.equal(smoother.next(reading(0, false, 500)), 500);
    assert.equal(smoother.next(reading(10_000, true, 900)), 500, 'window');
    smoother.reset();
    assert.equal(smoother.next(reading(HOUSE_HOLD_MS, false, 700)), 700, 'no previous reading after an outage');
  });
});
