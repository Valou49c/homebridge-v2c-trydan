// Matter accessories of earlier versions, replaced (ADR 0003, "0.3.0" and "0.4.0").
//
// Homebridge 2.5 re-registers a cached accessory whose structure changed under the same UUID, keeping its
// endpoint id and uniqueId (dist/matter/server/AccessoryManager.js, registerAccessory). How the Home app
// treats a device that keeps its identity but changes device types is not documented: an accessory that
// changes type gets a new UUID, the old one is removed once every charger is identified, after its cached
// energy total has been read (the counter never goes back).

/** Which energy total of the current accessories a replaced accessory carries */
export type EnergyTotal = 'chargeWh' | 'houseWh';

export interface RetiredAccessory {
  /** UUID suffix after uuidSeed(charger ID) */
  suffix: string;
  /** Name it had in the Home app */
  name: string;
  /** Undefined: no energy to carry over */
  total: EnergyTotal | undefined;
  /** Why it is removed, for the log */
  reason: string;
}

export const LEGACY_ACCESSORIES: readonly RetiredAccessory[] = Object.freeze([
  /** "Voiture", OnOffOutlet with power and energy, 0.1.0 to 0.2.0: its energy goes to the charger accessory */
  { suffix: ':energy-charge', name: 'Voiture', total: 'chargeWh', reason: 'replaced in 0.3.0' },
  /** "Maison", always-on OnOffOutlet with power and energy, 0.2.0 only: its energy goes to houseWh */
  { suffix: ':energy-house', name: 'Maison', total: 'houseWh', reason: 'replaced in 0.3.0' },
  /** "Voiture", OnOffOutlet without measurement, 0.3.0 only: replaced by the measuring charger outlet */
  { suffix: ':control-car', name: 'Voiture', total: undefined, reason: 'replaced by the measuring charger outlet in 0.4.0' },
]);
