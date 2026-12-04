// Matter tiles of the lock and Charge now commands (ADR 0004), created only when the charger has its Matter
// accessories (enableEnergy, Matter enabled), like the outlet "Charger":
// - "Charger lock": a DoorLock (Homebridge 2.5 HomebridgeDoorLockServer, without credential features), lockState
//   Locked while Locked is 1, Unlocked while 0, null when unknown; lockDoor and unlockDoor go to the command
//   controller (enableLockControl);
// - "Charge now": an OnOffOutlet without measurement (Homebridge has no controllable on/off switch device type;
//   the Home app shows it as an outlet), OnOff = Timer 0 (enableScheduleControl).
// Both are "No Response" when offline or stale, never write by themselves, and follow the value read. No request and
// no URL here: the command controller is the only path to a write (ADR 0002, ADR 0004). Homebridge sets the state
// after a successful handler and asks plugins not to push state from inside a handler: pushes are deferred then.

import type { MatterAccessory } from 'homebridge';

import { traced } from '../control/commandTrace.js';
import type { TraceOptions } from '../control/commandTrace.js';
import { ControlRefusedError } from '../control/commandController.js';
import type { CommandDisplay } from '../control/commandController.js';
import { NO_MEASUREMENT } from '../energy/chargePower.js';
import { BridgedAccessory, withoutStack } from './bridgedAccessory.js';
import type { AccessoryLogger, MatterLike } from './bridgedAccessory.js';

export const LOCK_UUID_SUFFIX = ':lock';
export const CHARGE_NOW_UUID_SUFFIX = ':charge-now';

/** DoorLock.LockState (Matter): NotFullyLocked 0, Locked 1, Unlocked 2 */
export const MATTER_LOCKED = 1;
export const MATTER_UNLOCKED = 2;
/** DoorLock.LockType (Matter): Other */
export const MATTER_LOCK_TYPE_OTHER = 2;
/** DoorLock.OperatingMode (Matter): Normal */
export const MATTER_OPERATING_NORMAL = 0;

/** A command of the tile (the display is chosen by the platform). */
export interface TileCommand {
  request(on: boolean): Promise<void>;
  /** Tile value of the cached reading (locked, Charge now on), for toggle */
  cached(): boolean | undefined;
}

export interface CommandTileOptions {
  matter: MatterLike;
  uuid: string;
  /** Name of the language, or the cached accessory's name */
  displayName: string;
  /** Hashed serial (never the charger ID) */
  serial: string;
  /** Charger name, for logs */
  chargerName: string;
  firmware?: string;
  command: TileCommand;
  log: AccessoryLogger;
  trace: TraceOptions;
  /** Monotonic clock (ms) */
  now: () => number;
  /** Runs a callback after the current handler has returned (default: setImmediate) */
  defer?: (callback: () => void) => void;
}

/** Matter status of a refused or failed command: Busy for BUSY and RATE_LIMITED, Failure otherwise (as "Charger"). */
export function matterCommandError(status: MatterLike['status'], error: unknown): Error {
  if (error instanceof ControlRefusedError) {
    return error.reason === 'BUSY' || error.reason === 'RATE_LIMITED'
      ? new status.Busy(`Command refused: ${error.reason}`)
      : new status.Failure(`Command refused: ${error.reason}`);
  }
  return new status.Failure('Command failed');
}

/** Shared part: the tile value, held during a command, and the handler flow. */
abstract class CommandTile extends BridgedAccessory {
  protected readonly options: CommandTileOptions;
  readonly #defer: (callback: () => void) => void;
  #handlersRunning = 0;
  #holding = false;

  protected constructor(options: CommandTileOptions) {
    super({
      matter: options.matter, uuid: options.uuid, displayName: options.displayName, chargerName: options.chargerName,
      log: options.log, now: options.now, measuring: false,
    });
    this.options = options;
    this.#defer = options.defer ?? ((callback) => setImmediate(callback));
  }

  /** CommandDisplay of this tile: holds the value shown while a command is applied */
  readonly display: CommandDisplay = {
    hold: () => {
      // The value is shown by Homebridge after a Matter handler, or by the read-back after a HAP command
      this.#holding = true;
    },
    release: (pushCached) => {
      this.#holding = false;
      if (pushCached) {
        this.pushAll();
      }
    },
  };

  /** Fresh reading: the tile value (undefined when unknown), reachable again. */
  update(on: boolean | undefined): void {
    this.setFresh(on, NO_MEASUREMENT, 0);
  }

  protected canPush(): boolean {
    return !this.#holding && this.#handlersRunning === 0;
  }

  protected override canPushOnOff(): boolean {
    return this.canPush();
  }

  /** Runs a command from a handler; `shown` records the value Homebridge sets after it succeeds. */
  protected async run(label: string, target: () => boolean, shown: (on: boolean) => void): Promise<void> {
    const { command } = this.options;
    this.#handlersRunning++;
    try {
      let on = false;
      await traced(this.options.trace, `set "${this.displayName}" ${label}`, undefined, async () => {
        on = target();
        await command.request(on);
      });
      shown(on);
    } catch (error) {
      throw withoutStack(matterCommandError(this.options.matter.status, error));
    } finally {
      this.#defer(() => {
        this.#handlersRunning--;
        this.pushAll();
      });
    }
  }

  protected base(deviceType: MatterAccessory['deviceType'], serialSuffix: string): MatterAccessory {
    const { serial, firmware, displayName } = this.options;
    const accessory: MatterAccessory = {
      UUID: this.uuid,
      displayName,
      deviceType,
      serialNumber: `${serial}-${serialSuffix}`,
      manufacturer: 'V2C',
      model: 'Trydan',
      context: { serial },
    };
    if (firmware !== undefined) {
      accessory.firmwareRevision = firmware;
    }
    return accessory;
  }
}

/** "Charger lock": a Matter DoorLock (enableLockControl). */
export class ChargerLock extends CommandTile {
  #shownLock: boolean | undefined;

  constructor(options: CommandTileOptions) {
    super(options);
  }

  definition(): MatterAccessory {
    const locked = this.state.onOff;
    return {
      ...this.base(this.options.matter.deviceTypes.DoorLock, 'lock'),
      clusters: {
        doorLock: {
          lockState: locked === undefined ? null : locked ? MATTER_LOCKED : MATTER_UNLOCKED,
          lockType: MATTER_LOCK_TYPE_OTHER,
          actuatorEnabled: true,
          operatingMode: MATTER_OPERATING_NORMAL,
        },
      },
      handlers: {
        doorLock: {
          lockDoor: () => this.run('locked', () => true, (on) => (this.#shownLock = on)),
          unlockDoor: () => this.run('unlocked', () => false, (on) => (this.#shownLock = on)),
        },
      },
    };
  }

  override markRegistered(): void {
    this.#shownLock = undefined;
    super.markRegistered();
  }

  // The lock value travels in the base state's onOff slot, but is pushed to the DoorLock cluster, never to OnOff
  protected override canPushOnOff(): boolean {
    return false;
  }

  protected override pushAll(): void {
    super.pushAll();
    const locked = this.state.onOff;
    if (this.registered && locked !== undefined && locked !== this.#shownLock && this.canPush()) {
      this.#shownLock = locked;
      this.pushCluster('doorLock', { lockState: locked ? MATTER_LOCKED : MATTER_UNLOCKED });
    }
  }
}

/** "Charge now": a Matter OnOffOutlet without measurement (enableScheduleControl), OnOff = Timer 0. */
export class ChargeNowOutlet extends CommandTile {
  constructor(options: CommandTileOptions) {
    super(options);
  }

  definition(): MatterAccessory {
    return {
      ...this.base(this.options.matter.deviceTypes.OnOffOutlet, 'charge-now'),
      clusters: { onOff: { onOff: this.state.onOff ?? false } },
      handlers: {
        onOff: {
          on: () => this.run('on', () => true, (on) => this.noteOnOffShown(on)),
          off: () => this.run('off', () => false, (on) => this.noteOnOffShown(on)),
          toggle: () => this.run('toggle', () => {
            const on = this.options.command.cached();
            if (on === undefined) {
              throw new ControlRefusedError('STALE');
            }
            return !on;
          }, (on) => this.noteOnOffShown(on)),
        },
      },
    };
  }
}
