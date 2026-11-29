// HomeKit accessory of one charger: two read-only occupancy sensors, a third one "Charging scheduled" only with
// showSchedule (read-only, the charger's Timer) and, only when enableControl is on, an Outlet "Charging allowed"
// (On = not paused) whose onSet goes through the pause controller.
// onGet handlers read the poller cache only, never the network. Service names come from the language
// option (src/i18n.ts) only for services created now: a cached service keeps its name.

import type { API, CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import { outletInUseValue, outletOnValue, toHomeKitValues } from './mapping.js';
import type { HomeKitValues } from './mapping.js';
import { connectionTag, traced } from '../control/commandTrace.js';
import type { TraceOptions } from '../control/commandTrace.js';
import type { OutletDisplay } from '../control/pauseController.js';
import { NAMES } from '../i18n.js';
import type { Names } from '../i18n.js';
import type { RealTimeReading } from '../v2c/types.js';

export const MANUFACTURER = 'V2C';
export const MODEL = 'Trydan';
export const PLUGGED_SUBTYPE = 'plugged';
export const CHARGING_SUBTYPE = 'charging';
export const CONTROL_SUBTYPE = 'charge-control';
export const SCHEDULE_SUBTYPE = 'schedule';

type Hap = API['hap'];

/** The pause controller as seen by the accessory. */
export interface ChargeControl {
  /** `name`: name of the Outlet in the Home app, for the logs */
  requestOn(on: boolean, display: OutletDisplay, name: string): Promise<void>;
}

export interface ChargerAccessoryOptions {
  hap: Hap;
  accessory: PlatformAccessory;
  /** SerialNumber (hash of the charger ID), undefined until the charger has been read */
  serial: string | undefined;
  /** True when the poller cache holds a successful reading that is not stale */
  isFresh: () => boolean;
  /** Present only when enableControl is on: adds the Outlet. Absent: the Outlet is removed if cached. */
  control?: ChargeControl;
  /** Debug trace of each HomeKit set of the Outlet (origin 'HomeKit') */
  trace?: TraceOptions;
  /** Names of the services created now (default: English); cached services keep theirs */
  names?: Readonly<Names>;
  /** showSchedule: adds the sensor "Charging scheduled"; off, it is removed if cached */
  showSchedule?: boolean;
}

export class ChargerAccessory implements OutletDisplay {
  readonly accessory: PlatformAccessory;
  /** True when a cached Outlet was removed because enableControl is off */
  readonly removedOutlet: boolean;
  /** True when a cached "Charging scheduled" sensor was removed because showSchedule is off */
  readonly removedSchedule: boolean;
  /** Name of the schedule sensor as created, restored or removed (logs) */
  readonly scheduleName: string;
  readonly #hap: Hap;
  readonly #isFresh: () => boolean;
  readonly #trace: TraceOptions | undefined;
  readonly #plugged: Service;
  readonly #charging: Service;
  readonly #outlet: Service | undefined;
  readonly #schedule: Service | undefined;
  /** Name of the Outlet as created, restored or removed (logs) */
  readonly outletName: string;
  #values: HomeKitValues | undefined;
  #firmware: string | undefined;
  /** Outlet On derived from the latest applied reading */
  #outletOn: boolean | undefined;
  /** Outlet On currently shown to HomeKit */
  #outletShown: boolean | undefined;
  #outletInUse: boolean | undefined;
  #holding = false;

  constructor(options: ChargerAccessoryOptions) {
    this.accessory = options.accessory;
    this.#hap = options.hap;
    this.#isFresh = options.isFresh;
    this.#trace = options.trace;
    const { Service: S, Characteristic: C } = this.#hap;

    const info = this.accessory.getService(S.AccessoryInformation) ?? this.accessory.addService(S.AccessoryInformation);
    info.setCharacteristic(C.Manufacturer, MANUFACTURER).setCharacteristic(C.Model, MODEL);
    if (options.serial !== undefined) {
      info.setCharacteristic(C.SerialNumber, options.serial);
    }

    const names = options.names ?? NAMES.en;
    this.#plugged = this.#sensor(PLUGGED_SUBTYPE, names.plugged, (values) => values.vehicleConnected);
    this.#charging = this.#sensor(CHARGING_SUBTYPE, names.charging, (values) => values.charging);

    const existingSchedule = this.accessory.getServiceById(S.OccupancySensor, SCHEDULE_SUBTYPE);
    if (options.showSchedule === true) {
      this.removedSchedule = false;
      this.#schedule = this.#sensor(SCHEDULE_SUBTYPE, names.schedule, (values) => values.scheduled, false);
      this.scheduleName = this.#nameOf(this.#schedule, names.schedule);
    } else {
      this.#schedule = undefined;
      this.removedSchedule = existingSchedule !== undefined;
      this.scheduleName = existingSchedule === undefined ? names.schedule : this.#nameOf(existingSchedule, names.schedule);
      if (existingSchedule !== undefined) {
        this.accessory.removeService(existingSchedule);
      }
    }

    const existingOutlet = this.accessory.getServiceById(S.Outlet, CONTROL_SUBTYPE);
    if (options.control === undefined) {
      this.#outlet = undefined;
      this.outletName = existingOutlet === undefined ? names.control : this.#nameOf(existingOutlet, names.control);
      this.removedOutlet = existingOutlet !== undefined;
      if (existingOutlet !== undefined) {
        this.accessory.removeService(existingOutlet);
      }
    } else {
      this.removedOutlet = false;
      this.#outlet = existingOutlet ?? this.accessory.addService(S.Outlet, names.control, CONTROL_SUBTYPE);
      this.outletName = this.#ensureConfiguredName(this.#outlet, names.control);
      this.#setupOutlet(this.#outlet, options.control);
    }
  }

  /** Applies a new successful reading; characteristics are pushed only when their value changes. */
  update(reading: RealTimeReading): void {
    const { Characteristic: C } = this.#hap;
    const previous = this.#values;
    const next = toHomeKitValues(reading.state, previous);
    this.#values = next;

    this.#push(this.#plugged, C.OccupancyDetected, previous?.vehicleConnected, next.vehicleConnected);
    this.#push(this.#charging, C.OccupancyDetected, previous?.charging, next.charging);
    this.#push(this.#plugged, C.StatusFault, previous?.statusFault, next.statusFault);
    this.#push(this.#charging, C.StatusFault, previous?.statusFault, next.statusFault);
    if (this.#schedule !== undefined) {
      this.#push(this.#schedule, C.OccupancyDetected, previous?.scheduled, next.scheduled);
    }

    if (this.#outlet !== undefined) {
      const inUse = outletInUseValue(reading.state);
      if (inUse !== this.#outletInUse) {
        this.#outletInUse = inUse;
        this.#outlet.updateCharacteristic(C.OutletInUse, inUse);
      }
      this.#outletOn = outletOnValue(reading.state.paused);
      if (!this.#holding) {
        this.#showOutletOn();
      }
    }

    const firmware = reading.state.firmwareVersion;
    if (firmware !== undefined && firmware !== this.#firmware) {
      this.#firmware = firmware;
      this.accessory.getService(this.#hap.Service.AccessoryInformation)?.updateCharacteristic(C.FirmwareRevision, firmware);
    }
  }

  holdOutletOn(on: boolean): void {
    this.#holding = true;
    this.#outletShown = on;
  }

  releaseOutletOn(pushCached: boolean): void {
    this.#holding = false;
    if (pushCached) {
      this.#showOutletOn();
    }
  }

  /** Current values (for tests and logs); undefined before the first reading. */
  get values(): HomeKitValues | undefined {
    return this.#values;
  }

  get hasOutlet(): boolean {
    return this.#outlet !== undefined;
  }

  get hasSchedule(): boolean {
    return this.#schedule !== undefined;
  }

  #setupOutlet(outlet: Service, control: ChargeControl): void {
    const { Characteristic: C } = this.#hap;
    outlet.getCharacteristic(C.On)
      .onGet(() => {
        this.#current();
        if (this.#holding && this.#outletShown !== undefined) {
          return this.#outletShown;
        }
        if (this.#outletOn === undefined) {
          throw this.#noResponse();
        }
        return this.#outletOn;
      })
      .onSet(async (value: CharacteristicValue, _context, connection) => {
        const on = value === true || value === 1;
        const request = () => control.requestOn(on, this, this.outletName);
        try {
          await (this.#trace === undefined
            ? request()
            : traced(this.#trace, `set "${this.outletName}" ${on ? 'on' : 'off'}`, connectionTag(connection?.sessionID), request));
        } catch {
          // Refused or failed: logged by the controller; HomeKit shows "No Response"
          throw this.#noResponse();
        }
      });
    outlet.getCharacteristic(C.OutletInUse).onGet(() => {
      this.#current();
      if (this.#outletInUse === undefined) {
        throw this.#noResponse();
      }
      return this.#outletInUse;
    });
  }

  #showOutletOn(): void {
    if (this.#outlet !== undefined && this.#outletOn !== undefined && this.#outletOn !== this.#outletShown) {
      this.#outletShown = this.#outletOn;
      this.#outlet.updateCharacteristic(this.#hap.Characteristic.On, this.#outletOn);
    }
  }

  /** `fault`: the sensor exposes StatusFault (the two charge sensors; not the schedule sensor) */
  #sensor(subtype: string, name: string, pick: (values: HomeKitValues) => CharacteristicValue, fault = true): Service {
    const { Service: S, Characteristic: C } = this.#hap;
    const service = this.accessory.getServiceById(S.OccupancySensor, subtype) ?? this.accessory.addService(S.OccupancySensor, name, subtype);
    this.#ensureConfiguredName(service, name);
    service.getCharacteristic(C.OccupancyDetected).onGet(() => pick(this.#current()));
    if (fault) {
      service.getCharacteristic(C.StatusFault).onGet(() => this.#current().statusFault);
    }
    return service;
  }

  /**
   * The Home app names a service added after pairing after the accessory unless it exposes
   * ConfiguredName. The characteristic is added only when absent: when it exists (restored from
   * Homebridge's cache, which serializes characteristic values), its value may be a name chosen by the
   * user in the Home app and is left untouched. When absent, it takes the service's existing Name (a
   * service restored from the cache keeps its name whatever the language), else the name of the language.
   * Returns the service's Name.
   */
  #ensureConfiguredName(service: Service, name: string): string {
    const { Characteristic: C } = this.#hap;
    const current = this.#nameOf(service, name);
    if (!service.testCharacteristic(C.ConfiguredName)) {
      service.addCharacteristic(C.ConfiguredName).updateValue(current);
    }
    return current;
  }

  /** The service's Name characteristic, or `fallback` when it has none. */
  #nameOf(service: Service, fallback: string): string {
    const { Characteristic: C } = this.#hap;
    const value = service.testCharacteristic(C.Name) ? service.getCharacteristic(C.Name).value : undefined;
    return typeof value === 'string' && value.trim() !== '' ? value : fallback;
  }

  /** Cached values, or "No Response" when nothing fresh is available. */
  #current(): HomeKitValues {
    if (this.#values === undefined || !this.#isFresh()) {
      throw this.#noResponse();
    }
    return this.#values;
  }

  #noResponse(): Error {
    return new this.#hap.HapStatusError(this.#hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  #push(service: Service, characteristic: Parameters<Service['updateCharacteristic']>[0], before: number | undefined, after: number): void {
    if (before !== after) {
      service.updateCharacteristic(characteristic, after);
    }
  }
}
