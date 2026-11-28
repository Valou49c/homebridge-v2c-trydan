// House consumption without the car, shown on the Matter house sensor (ADR 0003; enableHousePower since 0.4.0). Pure, no I/O.
//
// With the V2C clamp meter, HousePower is the total grid power, car included (= GridPower), also while
// charging: checked during a charge, HousePower - ChargePower gave the same house value as the V2C app
// (ADR 0003; docs/v2c-api-observations.md). The formula is isolated here with two strategies;
// HOUSE_POWER_STRATEGY selects the one used.
//
// Transitions are smoothed: ChargePower and HousePower are not refreshed at the same moment (about 7 kW
// of "house" for a few seconds after a pause), so the last stable value is kept for 20 s after a
// change of paused, of ChargeState, or a ChargePower step of more than 1000 W between two readings.

import type { ChargerState } from '../v2c/types.js';
import { MAX_PLAUSIBLE_POWER_W, milli } from './chargePower.js';
import type { MatterPowerValues } from './chargePower.js';

/**
 * - subtract: HousePower includes the charge; house = max(0, HousePower - ChargePower)
 * - direct: HousePower is already the house without the car
 */
export type HouseStrategy = 'subtract' | 'direct';

/** Strategy used by the plugin (not a configuration option): subtract, confirmed by a reading during a charge. */
export const HOUSE_POWER_STRATEGY: HouseStrategy = 'subtract';

export type HouseInputs = Pick<ChargerState, 'housePowerW' | 'chargePowerW'>;

function plausible(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0 && value <= MAX_PLAUSIBLE_POWER_W;
}

/**
 * House consumption without the car, in W; undefined when HousePower (or, for subtract, ChargePower) is
 * missing or not plausible. Subtract uses the raw ChargePower, the value HousePower would include (not the
 * 0 W shown by the charger accessory while paused).
 */
export function housePowerW(state: HouseInputs, strategy: HouseStrategy = HOUSE_POWER_STRATEGY): number | undefined {
  const house = state.housePowerW;
  if (!plausible(house)) {
    return undefined;
  }
  if (strategy === 'direct') {
    return house;
  }
  const charge = state.chargePowerW;
  if (!plausible(charge)) {
    return undefined;
  }
  return Math.max(0, house - charge);
}

/** Last stable value kept this long after a transition */
export const HOUSE_HOLD_MS = 20_000;
/** A ChargePower change larger than this between two readings is a transition */
export const CHARGE_STEP_W = 1000;

export interface SmootherInput {
  /** Monotonic time of the reading, ms */
  at: number;
  paused: boolean | undefined;
  chargeState: ChargerState['chargeState'];
  chargePowerW: number;
  /** housePowerW() of the reading */
  houseW: number | undefined;
}

/**
 * Smoothed house power. Each transition (re)starts a 20 s window during which the last stable value is kept;
 * after it, the current value is shown at once (a real change of the house shows at most 20 s late). An
 * unusable value keeps the last stable value for at most 20 s, then gives undefined. A first reading inside a
 * transition is shown as is (nothing better is known).
 */
export class HouseSmoother {
  #previous: { paused: boolean | undefined; chargeState: SmootherInput['chargeState']; chargePowerW: number } | undefined;
  #holdUntil: number | undefined;
  #stable: number | undefined;
  #invalidSince: number | undefined;

  next(input: SmootherInput): number | undefined {
    const { at, houseW } = input;
    const previous = this.#previous;
    if (previous !== undefined && (previous.paused !== input.paused || previous.chargeState !== input.chargeState
      || !(Math.abs(input.chargePowerW - previous.chargePowerW) <= CHARGE_STEP_W))) {
      this.#holdUntil = at + HOUSE_HOLD_MS;
    }
    this.#previous = { paused: input.paused, chargeState: input.chargeState, chargePowerW: input.chargePowerW };

    if (houseW === undefined) {
      this.#invalidSince ??= at;
      if (at - this.#invalidSince >= HOUSE_HOLD_MS) {
        this.#stable = undefined;
      }
      return this.#stable;
    }
    this.#invalidSince = undefined;
    const holding = this.#holdUntil !== undefined && at < this.#holdUntil;
    if (!holding || this.#stable === undefined) {
      this.#stable = houseW;
    }
    return this.#stable;
  }

  /** Outage or stale cache: the next reading is a new reference. */
  reset(): void {
    this.#previous = undefined;
    this.#holdUntil = undefined;
    this.#stable = undefined;
    this.#invalidSince = undefined;
  }
}

/** Matter ElectricalPowerMeasurement values of the house sensor: power only (no house voltage or current is known). */
export function matterHouseValues(powerW: number | undefined): MatterPowerValues {
  return { activePower: powerW === undefined ? null : milli(powerW), voltage: null, activeCurrent: null };
}
