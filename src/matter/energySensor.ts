// Matter energy sensors (ADR 0003, 0.3.0 and 0.4.0): ElectricalSensor endpoints with power and energy measurement.
// Names come from the language option (src/i18n.ts; a cached accessory keeps its name).
// - Charger ("Charger", "Borne", "Cargador"), only without enableControl (otherwise the charger accessory is the
//   outlet of chargerOutlet.ts): charging power
//   (0 W while paused, otherwise the raw ChargePower; L1 voltage and current) and the integrated charging energy
//   (chargeWh).
// - House ("House", "Maison", "Casa"), only with enableHousePower (needs the V2C clamp meter): house consumption without the car
//   (smoothed, src/energy/housePower.ts) and its integrated energy (houseWh).
// activePower is null when offline or stale, and the accessory then shows "No Response". The energy attribute
// is pushed at most every 60 s.
// A sensor has no OnOff cluster and no handler: it never receives a command and has no access to the pause
// controller (no path to a write). The Home app shows it as a "Not supported" ("Non géré") tile (watts in its details) and counts
// it in the "Power" summary of its room and home (observed with iOS 27.2.1).

import type { MatterAccessory } from 'homebridge';

import type { MatterPowerValues } from '../energy/chargePower.js';
import { BridgedAccessory } from './bridgedAccessory.js';
import type { AccessoryLogger, MatterLike } from './bridgedAccessory.js';

export const CHARGER_UUID_SUFFIX = ':energy-charger-sensor';
/** Same suffix since the 0.2.0 development test C and 0.3.0: its cache is reused as is */
export const HOUSE_UUID_SUFFIX = ':energy-house-sensor';

export interface EnergySensorOptions {
  matter: MatterLike;
  uuid: string;
  /** Name of the language, or the cached accessory's name */
  displayName: string;
  /** Hashed serial (never the charger ID) */
  serial: string;
  /** Appended to the hashed serial for the Matter serial number ("charger", "house") */
  serialSuffix: string;
  chargerName: string;
  firmware?: string;
  log: AccessoryLogger;
  /** Monotonic clock (ms) */
  now: () => number;
}

export class EnergySensor extends BridgedAccessory {
  readonly #options: EnergySensorOptions;

  constructor(options: EnergySensorOptions) {
    super({
      matter: options.matter, uuid: options.uuid, displayName: options.displayName, chargerName: options.chargerName,
      log: options.log, now: options.now,
    });
    this.#options = options;
  }

  definition(): MatterAccessory {
    const { matter, serial, serialSuffix, firmware, displayName } = this.#options;
    const accessory: MatterAccessory = {
      UUID: this.uuid,
      displayName,
      deviceType: matter.deviceTypes.ElectricalSensor,
      serialNumber: `${serial}-${serialSuffix}`,
      manufacturer: 'V2C',
      model: 'Trydan',
      context: { serial },
      clusters: {
        electricalPowerMeasurement: { ...this.state.power },
        electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: Math.round(this.state.energyMwh) } },
      },
    };
    if (firmware !== undefined) {
      accessory.firmwareRevision = firmware;
    }
    return accessory;
  }

  /** New power from a fresh reading and the energy total. */
  update(power: MatterPowerValues, energyWh: number): void {
    this.setFresh(undefined, power, energyWh);
  }
}
