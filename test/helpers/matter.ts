// Fake api.matter: records registrations and state updates, keeps a per-accessory cluster state like
// Homebridge's cache, and invokes OnOff handlers the way Homebridge does (handler first, then the
// OnOff state is set only if the handler succeeded).

import type { MatterAccessory } from 'homebridge';

import { hap } from './homebridge.js';

class FakeStatus extends Error {
  constructor(readonly status: string, message?: string) {
    super(message ?? status);
    this.name = status;
  }
}

export class Busy extends FakeStatus {
  constructor(message?: string) {
    super('Busy', message);
  }
}

export class Failure extends FakeStatus {
  constructor(message?: string) {
    super('Failure', message);
  }
}

export class InvalidInState extends FakeStatus {
  constructor(message?: string) {
    super('InvalidInState', message);
  }
}

export class InvalidAction extends FakeStatus {
  constructor(message?: string) {
    super('InvalidAction', message);
  }
}

export interface StateUpdate {
  uuid: string;
  cluster: string;
  attributes: Record<string, unknown>;
  /** True when the update happened while a handler was running (Homebridge asks plugins not to) */
  duringHandler: boolean;
}

type ClusterState = Record<string, Record<string, unknown>>;

export class FakeMatter {
  readonly uuid = hap.uuid;
  readonly deviceTypes = { OnOffOutlet: { name: 'OnOffOutlet' }, ElectricalSensor: { name: 'ElectricalSensor' }, DoorLock: { name: 'DoorLock' } };
  readonly status = { Busy, Failure, InvalidInState, InvalidAction };
  readonly registered: MatterAccessory[] = [];
  readonly unregistered: MatterAccessory[] = [];
  readonly updates: StateUpdate[] = [];
  /** Homebridge's cluster state per accessory (survives "restarts" when the same FakeMatter is reused) */
  readonly state = new Map<string, ClusterState>();
  #handlersRunning = 0;

  async registerPlatformAccessories(_plugin: string, _platform: string, accessories: MatterAccessory[]): Promise<void> {
    for (const accessory of accessories) {
      this.registered.push(accessory);
      if (!this.state.has(accessory.UUID)) {
        // A new accessory starts from the declared clusters; a cached one keeps its cached state
        this.state.set(accessory.UUID, structuredClone(accessory.clusters ?? {}) as ClusterState);
      }
    }
  }

  async unregisterPlatformAccessories(_plugin: string, _platform: string, accessories: MatterAccessory[]): Promise<void> {
    for (const accessory of accessories) {
      this.unregistered.push(accessory);
      this.state.delete(accessory.UUID);
    }
  }

  async updateAccessoryState(uuid: string, cluster: string, attributes: Record<string, unknown>): Promise<void> {
    this.updates.push({ uuid, cluster, attributes: structuredClone(attributes), duringHandler: this.#handlersRunning > 0 });
    const state = this.state.get(uuid);
    if (state === undefined) {
      throw new Error('accessory not registered');
    }
    state[cluster] = { ...state[cluster], ...attributes };
  }

  /** True: getAccessoryState answers after a macrotask (a removal not waiting for it would win the race) */
  slowReads = false;

  async getAccessoryState(uuid: string, cluster: string): Promise<Record<string, unknown> | undefined> {
    if (this.slowReads) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    return this.state.get(uuid)?.[cluster];
  }

  /** Puts an accessory in Homebridge's cache as an earlier version left it (definition and cluster state). */
  seedCache(accessory: MatterAccessory, state: ClusterState): MatterAccessory {
    this.state.set(accessory.UUID, structuredClone(state));
    return accessory;
  }

  /** Last registered definition of an accessory. */
  accessory(uuid: string): MatterAccessory {
    const found = [...this.registered].reverse().find((accessory) => accessory.UUID === uuid);
    if (found === undefined) {
      throw new Error('not registered');
    }
    return found;
  }

  value(uuid: string, cluster: string, attribute: string): unknown {
    return this.state.get(uuid)?.[cluster]?.[attribute];
  }

  /** Runs an OnOff command as Homebridge does: handler, then the OnOff state if it succeeded. */
  async invoke(uuid: string, command: 'on' | 'off' | 'toggle'): Promise<void> {
    const handlers = this.accessory(uuid).handlers as Record<string, Record<string, (() => Promise<void>) | undefined>> | undefined;
    const handler = handlers?.onOff?.[command];
    if (handler === undefined) {
      throw new Error(`No handler registered for onOff.${command}`);
    }
    this.#handlersRunning++;
    try {
      await handler();
    } finally {
      this.#handlersRunning--;
    }
    const state = this.state.get(uuid);
    if (state !== undefined) {
      const current = state.onOff?.onOff === true;
      state.onOff = { ...state.onOff, onOff: command === 'on' ? true : command === 'off' ? false : !current };
    }
  }

  /** Runs a DoorLock command as Homebridge 2.5 does (HomebridgeDoorLockServer): handler, then lockState if it succeeded. */
  async invokeLock(uuid: string, command: 'lockDoor' | 'unlockDoor'): Promise<void> {
    const handlers = this.accessory(uuid).handlers as Record<string, Record<string, (() => Promise<void>) | undefined>> | undefined;
    const handler = handlers?.doorLock?.[command];
    if (handler === undefined) {
      throw new Error(`No handler registered for doorLock.${command}`);
    }
    this.#handlersRunning++;
    try {
      await handler();
    } finally {
      this.#handlersRunning--;
    }
    const state = this.state.get(uuid);
    if (state !== undefined) {
      state.doorLock = { ...state.doorLock, lockState: command === 'lockDoor' ? 1 : 2 };
    }
  }

  updatesOf(uuid: string, cluster: string): Record<string, unknown>[] {
    return this.updates.filter((update) => update.uuid === uuid && update.cluster === cluster).map((update) => update.attributes);
  }
}
