// Shared part of the Matter accessories (ADR 0003, 0.4.0): the charger (OnOffOutlet with measurement, or
// ElectricalSensor without enableControl) and the house (ElectricalSensor). State, pushes to Homebridge
// (reachability on change, power on change, energy at most every 60 s, OnOff when the subclass allows it) and
// logging of failed pushes. No request and no URL here.

import type { MatterAccessory, MatterAPI } from 'homebridge';

import { NO_MEASUREMENT } from '../energy/chargePower.js';
import type { MatterPowerValues } from '../energy/chargePower.js';

export const ENERGY_PUSH_MIN_INTERVAL_MS = 60_000;

/**
 * Bridged reachability: BridgedDeviceBasicInformation.reachable on the accessory's root endpoint. Homebridge
 * 2.5 sets it to true at registration and lists the cluster in api.matter.clusterNames, but not in its typed
 * state map: the untyped overload of updateAccessoryState is used (as homebridge-shelly-matter does).
 */
export const REACHABILITY_CLUSTER = 'bridgedDeviceBasicInformation';

/** The subset of api.matter used by the plugin. */
export type MatterLike = Pick<MatterAPI, 'uuid' | 'deviceTypes' | 'status' | 'registerPlatformAccessories'
  | 'unregisterPlatformAccessories' | 'updateAccessoryState' | 'getAccessoryState'>;

export interface AccessoryLogger {
  info(message: string): void;
  warn(message: string): void;
  debug(message: string): void;
}

/**
 * Homebridge 2.5 logs every handler error at error level with util.inspect (BehaviorRegistry.executeHandler:
 * `log.error('Handler error for ...', error)`), debug mode or not: a refusal would print a full stack trace.
 * A refusal is expected, not a bug: its stack is reduced to "Name: message" (the plugin already logs the
 * refusal). The Matter status sent to the controller is unchanged.
 */
export function withoutStack(error: Error): Error {
  error.stack = `${error.name}: ${error.message}`;
  return error;
}

export interface BridgedAccessoryOptions {
  matter: MatterLike;
  uuid: string;
  /** Name shown in the Home app (src/i18n.ts, or the cached accessory's name) */
  displayName: string;
  /** Charger name, for logs */
  chargerName: string;
  log: AccessoryLogger;
  /** Monotonic clock (ms) */
  now: () => number;
  /**
   * False for an accessory without power and energy measurement (the lock and Charge now tiles): those clusters
   * are never pushed. Default: true.
   */
  measuring?: boolean;
}

export interface BridgedState {
  onOff: boolean | undefined;
  power: MatterPowerValues;
  energyMwh: number;
  /** False while the charger is offline or the cache stale: the Home app shows "No Response" */
  reachable: boolean;
}

export abstract class BridgedAccessory {
  readonly uuid: string;
  readonly displayName: string;
  protected readonly bridged: BridgedAccessoryOptions;
  #registered = false;
  /** Latest values derived from readings */
  #state: BridgedState = { onOff: undefined, power: NO_MEASUREMENT, energyMwh: 0, reachable: true };
  /** Values last pushed to Matter (or set by Homebridge after a successful handler) */
  #shownOnOff: boolean | undefined;
  #shownPower: MatterPowerValues | undefined;
  #shownEnergyMwh: number | undefined;
  /** Homebridge registers the accessory as reachable */
  #shownReachable = true;
  #energyPushedAt: number | undefined;
  #errorLogged = false;
  #unavailableReason = 'no fresh reading';

  protected constructor(options: BridgedAccessoryOptions) {
    this.bridged = options;
    this.uuid = options.uuid;
    this.displayName = options.displayName;
  }

  get registered(): boolean {
    return this.#registered;
  }

  get reachable(): boolean {
    return this.#state.reachable;
  }

  /** The accessory to register (initial state used only when Homebridge has no cached state). */
  abstract definition(): MatterAccessory;

  /** Current values (for the initial cluster state of the definition) */
  protected get state(): Readonly<BridgedState> {
    return this.#state;
  }

  /** Called once registerPlatformAccessories has resolved: pushes the current state. */
  markRegistered(): void {
    this.#registered = true;
    this.#shownOnOff = undefined;
    this.#shownPower = undefined;
    this.#shownEnergyMwh = undefined;
    this.#energyPushedAt = undefined;
    this.#shownReachable = true;
    this.pushAll();
  }

  /** Raises the energy total (restored value), without pushing. */
  raiseEnergyWh(energyWh: number): void {
    this.#state = { ...this.#state, energyMwh: Math.max(this.#state.energyMwh, Math.round(energyWh * 1000)) };
  }

  /**
   * Offline, stale cache, or (house sensor) clamp meter error: no measurement, and "No Response" in the Home app.
   * `reason` is only for the debug line.
   */
  setUnavailable(reason = 'no fresh reading'): void {
    this.#state = { ...this.#state, power: NO_MEASUREMENT, reachable: false };
    this.#unavailableReason = reason;
    this.pushAll();
  }

  /** New values from a fresh reading and the energy total (never lowered). */
  protected setFresh(onOff: boolean | undefined, power: MatterPowerValues, energyWh: number): void {
    this.#state = { onOff, power, energyMwh: Math.max(this.#state.energyMwh, Math.round(energyWh * 1000)), reachable: true };
    this.pushAll();
  }

  /** OnOff value set by Homebridge itself after a successful handler (not pushed again). */
  protected noteOnOffShown(onOff: boolean): void {
    this.#shownOnOff = onOff;
  }

  /** False while OnOff must not be pushed (a handler runs, or a command waits for its read-back). */
  protected canPushOnOff(): boolean {
    return true;
  }

  protected pushAll(): void {
    if (!this.#registered) {
      return;
    }
    const { onOff, power, energyMwh, reachable } = this.#state;
    const { displayName, chargerName, log } = this.bridged;
    if (reachable !== this.#shownReachable) {
      this.#shownReachable = reachable;
      this.#push(REACHABILITY_CLUSTER, { reachable });
      log.debug(`${chargerName}: Matter "${displayName}" ${reachable ? 'reachable again' : `unreachable (${this.#unavailableReason})`}`);
    }
    if (onOff !== undefined && onOff !== this.#shownOnOff && this.canPushOnOff()) {
      this.#shownOnOff = onOff;
      this.#push('onOff', { onOff });
    }
    if (this.bridged.measuring === false) {
      return;
    }
    const shown = this.#shownPower;
    if (shown === undefined || shown.activePower !== power.activePower || shown.voltage !== power.voltage || shown.activeCurrent !== power.activeCurrent) {
      this.#shownPower = power;
      this.#push('electricalPowerMeasurement', { ...power });
    }
    const now = this.bridged.now();
    if (energyMwh !== this.#shownEnergyMwh
      && (this.#energyPushedAt === undefined || now - this.#energyPushedAt >= ENERGY_PUSH_MIN_INTERVAL_MS)) {
      this.#shownEnergyMwh = energyMwh;
      this.#energyPushedAt = now;
      this.#push('electricalEnergyMeasurement', { cumulativeEnergyImported: { energy: energyMwh } });
    }
  }

  /** Pushes attributes of another cluster (the DoorLock state), with the same failure logging. */
  protected pushCluster(cluster: string, attributes: Record<string, unknown>): void {
    if (this.#registered) {
      this.#push(cluster, attributes);
    }
  }

  #push(cluster: string, attributes: Record<string, unknown>): void {
    let pending: Promise<void>;
    try {
      pending = this.bridged.matter.updateAccessoryState(this.uuid, cluster, attributes);
    } catch (error) {
      this.#pushFailed(cluster, error);
      return;
    }
    pending.catch((error: unknown) => this.#pushFailed(cluster, error));
  }

  #pushFailed(cluster: string, error: unknown): void {
    const text = error instanceof Error ? error.name : 'error';
    const { chargerName, displayName, log } = this.bridged;
    if (!this.#errorLogged) {
      this.#errorLogged = true;
      log.warn(`${chargerName}: Matter update failed (${displayName}, ${cluster}, ${text}); later failures are logged at debug level`);
    } else {
      log.debug(`${chargerName}: Matter update failed (${displayName}, ${cluster}, ${text})`);
    }
  }
}
