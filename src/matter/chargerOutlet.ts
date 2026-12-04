// Matter outlet of the charger ("Charger", "Borne" or "Cargador", ADR 0003, 0.4.0): an OnOffOutlet WITH power and
// energy measurement, created with enableEnergy and enableControl (without enableControl, the charger accessory is
// the sensor of src/matter/energySensor.ts).
// It is the only measuring accessory of the charge: the "Power" summary of the room counts it once.
// - Power: 0 W while paused, otherwise the raw ChargePower (L1 voltage and current); null when offline or stale.
//   Energy: chargeWh, pushed at most every 60 s.
// - OnOff = not paused; "No Response" when offline or stale. Commands go to the same CommandController as the
//   HAP outlet. No request and no URL here: the controller is the only path to a write (ADR 0002).
// Homebridge runs a handler before it updates the OnOff state and asks plugins not to push state from inside
// a handler: OnOff pushes are therefore deferred while a handler runs.

import type { MatterAccessory } from 'homebridge';

import { traced } from '../control/commandTrace.js';
import type { TraceOptions } from '../control/commandTrace.js';
import { ControlRefusedError } from '../control/commandController.js';
import type { OutletDisplay } from '../control/commandController.js';
import type { MatterPowerValues } from '../energy/chargePower.js';
import { BridgedAccessory, withoutStack } from './bridgedAccessory.js';
import type { AccessoryLogger, MatterLike } from './bridgedAccessory.js';

/**
 * New in 0.4.0: neither the measuring outlet "Voiture" of 0.1/0.2 (removed by 0.3.0) nor the charger sensor
 * (another device type) is reused (src/matter/legacy.ts).
 */
export const CHARGER_OUTLET_UUID_SUFFIX = ':energy-charger-outlet';

/** The command controller as seen from Matter (the display is chosen by the platform). */
export interface OutletControl {
  requestOn(on: boolean): Promise<void>;
  /** Cached Paused value, for toggle */
  cachedPaused(): boolean | undefined;
}

export interface ChargerOutletOptions {
  matter: MatterLike;
  uuid: string;
  /** Name of the language, or the cached accessory's name */
  displayName: string;
  /** Hashed serial (never the charger ID) */
  serial: string;
  /** Charger name, for logs */
  chargerName: string;
  firmware?: string;
  control: OutletControl;
  log: AccessoryLogger;
  trace: TraceOptions;
  /** Monotonic clock (ms) */
  now: () => number;
  /** Runs a callback after the current handler has returned (default: setImmediate) */
  defer?: (callback: () => void) => void;
}

export class ChargerOutlet extends BridgedAccessory implements OutletDisplay {
  readonly #options: ChargerOutletOptions;
  readonly #defer: (callback: () => void) => void;
  #handlersRunning = 0;
  #holding = false;

  constructor(options: ChargerOutletOptions) {
    super({
      matter: options.matter, uuid: options.uuid, displayName: options.displayName, chargerName: options.chargerName,
      log: options.log, now: options.now,
    });
    this.#options = options;
    this.#defer = options.defer ?? ((callback) => setImmediate(callback));
  }

  definition(): MatterAccessory {
    const { matter, serial, firmware, displayName } = this.#options;
    const accessory: MatterAccessory = {
      UUID: this.uuid,
      displayName,
      deviceType: matter.deviceTypes.OnOffOutlet,
      serialNumber: `${serial}-outlet`,
      manufacturer: 'V2C',
      model: 'Trydan',
      context: { serial },
      clusters: {
        onOff: { onOff: this.state.onOff ?? false },
        electricalPowerMeasurement: { ...this.state.power },
        electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: Math.round(this.state.energyMwh) } },
      },
      handlers: {
        onOff: {
          on: () => this.#command('on', () => true),
          off: () => this.#command('off', () => false),
          toggle: () => this.#command('toggle', () => {
            const paused = this.#options.control.cachedPaused();
            if (paused === undefined) {
              throw new ControlRefusedError('STALE');
            }
            // Paused (off) -> resume (on), and the reverse
            return paused;
          }),
        },
      },
    };
    if (firmware !== undefined) {
      accessory.firmwareRevision = firmware;
    }
    return accessory;
  }

  /** OnOff, power and energy total from a fresh reading (reachable again). */
  update(onOff: boolean | undefined, power: MatterPowerValues, energyWh: number): void {
    this.setFresh(onOff, power, energyWh);
  }

  holdOutletOn(): void {
    // The value is shown by Homebridge after a Matter handler, or by the read-back after a HAP command
    this.#holding = true;
  }

  /** With `pushCached`, show the cached value now; otherwise the read-back reading (about to follow) does. */
  releaseOutletOn(pushCached: boolean): void {
    this.#holding = false;
    if (pushCached) {
      this.pushAll();
    }
  }

  protected override canPushOnOff(): boolean {
    return !this.#holding && this.#handlersRunning === 0;
  }

  async #command(command: 'on' | 'off' | 'toggle', target: () => boolean): Promise<void> {
    const { control } = this.#options;
    this.#handlersRunning++;
    try {
      let on = false;
      await traced(this.#options.trace, `set "${this.displayName}" ${command}`, undefined, async () => {
        on = target();
        await control.requestOn(on);
      });
      // Homebridge sets OnOff to the commanded value once the handler returns
      this.noteOnOffShown(on);
    } catch (error) {
      throw withoutStack(this.#toMatterError(error));
    } finally {
      this.#defer(() => {
        this.#handlersRunning--;
        this.pushAll();
      });
    }
  }

  #toMatterError(error: unknown): Error {
    const { status } = this.#options.matter;
    if (error instanceof ControlRefusedError) {
      switch (error.reason) {
      case 'BUSY':
      case 'RATE_LIMITED':
        return new status.Busy(`Command refused: ${error.reason}`);
      default:
        return new status.Failure(`Command refused: ${error.reason}`);
      }
    }
    return new status.Failure('Command failed');
  }
}
