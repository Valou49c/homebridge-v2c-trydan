// Test doubles around the real HAP implementation (devDependency @homebridge/hap-nodejs, same
// version as homebridge's). `homebridge` itself is only imported for types: importing it at
// runtime installs global error handlers.

import * as hap from '@homebridge/hap-nodejs';
import type { API, Logging, PlatformAccessory } from 'homebridge';

export { hap };

/** Minimal PlatformAccessory backed by a real hap.Accessory (PlatformAccessory is not exported by homebridge). */
export class FakePlatformAccessory {
  readonly hapAccessory: hap.Accessory;
  context: Record<string, unknown> = {};

  constructor(public displayName: string, public UUID: string, public category?: number, hapAccessory?: hap.Accessory) {
    this.hapAccessory = hapAccessory ?? new hap.Accessory(displayName, UUID);
  }

  /** Round trip through HAP's (de)serialization, as Homebridge's accessory cache does. */
  restoredFromCache(): FakePlatformAccessory {
    const restored = hap.Accessory.deserialize(hap.Accessory.serialize(this.hapAccessory));
    const copy = new FakePlatformAccessory(this.displayName, this.UUID, this.category, restored);
    copy.context = structuredClone(this.context);
    return copy;
  }

  get services(): hap.Service[] {
    return this.hapAccessory.services;
  }

  getService(nameOrType: Parameters<hap.Accessory['getService']>[0]): hap.Service | undefined {
    return this.hapAccessory.getService(nameOrType);
  }

  getServiceById(type: Parameters<hap.Accessory['getServiceById']>[0], subtype: string): hap.Service | undefined {
    return this.hapAccessory.getServiceById(type, subtype);
  }

  addService(...args: Parameters<hap.Accessory['addService']>): hap.Service {
    return this.hapAccessory.addService(...args);
  }

  removeService(service: hap.Service): void {
    this.hapAccessory.removeService(service);
  }
}

export function asPlatformAccessory(accessory: FakePlatformAccessory): PlatformAccessory {
  return accessory as unknown as PlatformAccessory;
}

export type LogLevel = 'info' | 'warn' | 'error' | 'debug' | 'success';
export interface LogEntry {
  level: LogLevel;
  message: string;
}

export function createLog(): { log: Logging; entries: LogEntry[]; at: (level: LogLevel) => string[] } {
  const entries: LogEntry[] = [];
  const record = (level: LogLevel) => (...args: unknown[]) => {
    entries.push({ level, message: args.map(String).join(' ') });
  };
  const log = {
    info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug'), success: record('success'),
    log: (level: LogLevel, ...args: unknown[]) => record(level)(...args),
    prefix: 'V2C Trydan',
  } as unknown as Logging;
  return { log, entries, at: (level) => entries.filter((entry) => entry.level === level).map((entry) => entry.message) };
}

export interface FakeApi {
  api: API;
  registered: FakePlatformAccessory[];
  unregistered: FakePlatformAccessory[];
  updated: FakePlatformAccessory[];
  emit: (event: string) => void;
  listeners: Map<string, (() => void)[]>;
}

export interface CreateApiOptions {
  /** Fake api.matter; when absent the API has no Matter at all (Homebridge 1.x shape) */
  matter?: unknown;
  /** Value returned by isMatterEnabled (default: matter !== undefined) */
  matterEnabled?: boolean;
  storagePath?: string;
  /** Result of versionGreaterOrEqual (default true) */
  versionOk?: boolean;
}

export function createApi(options: CreateApiOptions = {}): FakeApi {
  const listeners = new Map<string, (() => void)[]>();
  const registered: FakePlatformAccessory[] = [];
  const unregistered: FakePlatformAccessory[] = [];
  const updated: FakePlatformAccessory[] = [];
  const api = {
    hap,
    platformAccessory: FakePlatformAccessory,
    on: (event: string, handler: () => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), handler]);
    },
    registerPlatformAccessories: (_plugin: string, _platform: string, accessories: FakePlatformAccessory[]) => {
      registered.push(...accessories);
    },
    unregisterPlatformAccessories: (_plugin: string, _platform: string, accessories: FakePlatformAccessory[]) => {
      unregistered.push(...accessories);
    },
    updatePlatformAccessories: (accessories: FakePlatformAccessory[]) => {
      updated.push(...accessories);
    },
    ...('matter' in options ? {
      matter: options.matterEnabled === false ? undefined : options.matter,
      isMatterEnabled: () => options.matterEnabled ?? options.matter !== undefined,
      isMatterAvailable: () => true,
    } : {}),
    versionGreaterOrEqual: () => options.versionOk ?? true,
    user: { storagePath: () => options.storagePath ?? '/nonexistent-storage-for-tests' },
  } as unknown as API;
  const emit = (event: string) => {
    for (const handler of listeners.get(event) ?? []) {
      handler();
    }
  };
  return { api, registered, unregistered, updated, emit, listeners };
}

/** Value returned by a characteristic's onGet handler, through HAP. */
export async function readCharacteristic(service: hap.Service, characteristic: hap.WithUUID<new () => hap.Characteristic>): Promise<unknown> {
  return service.getCharacteristic(characteristic).handleGetRequest();
}

/** Value written by HomeKit, through HAP (runs the onSet handler). */
export async function writeCharacteristic(
  service: hap.Service,
  characteristic: hap.WithUUID<new () => hap.Characteristic>,
  value: hap.CharacteristicValue,
): Promise<unknown> {
  return service.getCharacteristic(characteristic).handleSetRequest(value);
}
