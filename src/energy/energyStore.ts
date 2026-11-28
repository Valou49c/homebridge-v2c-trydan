// Persistent energy totals (ADR 0003): one small JSON file in the Homebridge storage directory,
// <storagePath>/homebridge-v2c-trydan/energy.json, keyed by the hashed serial (never the charger ID).
// Atomic write (temporary file, fsync, rename); written at most every 15 min, plus on demand (end of a
// charging session, shutdown). Synchronous I/O on a ~200-byte file, a few times per hour: no timer, no
// pending promise at shutdown. Never throws: errors are reported through `onError`.

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export const ENERGY_DIR = 'homebridge-v2c-trydan';
export const ENERGY_FILE = 'energy.json';
export const MIN_WRITE_INTERVAL_MS = 15 * 60 * 1000;
const FORMAT_VERSION = 1;

export interface EnergyRecord {
  /** Cumulative charging energy (charger accessory; "Voiture" in 0.1/0.2), Wh */
  chargeWh: number;
  /**
   * Cumulative house energy without the car (house sensor, since 0.2.0), Wh. Kept unchanged while enableHousePower
   * is off (0.4.0). Optional: a 0.1.x file has none, and a 0.1.x plugin drops it at its next write (same format
   * version, unknown fields are not kept).
   */
  houseWh?: number;
}

function validWh(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

interface FileContent {
  version: number;
  chargers: Record<string, EnergyRecord & { updatedAt?: string }>;
}

export interface EnergyStoreOptions {
  /** Homebridge storage directory (api.user.storagePath()) */
  storagePath: string;
  /** Monotonic clock (ms), for the write interval */
  now: () => number;
  /** Wall clock, for updatedAt */
  wallClock?: () => number;
  onError: (operation: 'read' | 'write', error: unknown) => void;
}

const KEY = /^[0-9A-Fa-f]{10}$/;

function parse(text: string): Map<string, EnergyRecord> {
  const records = new Map<string, EnergyRecord>();
  const data: unknown = JSON.parse(text);
  if (typeof data !== 'object' || data === null || (data as FileContent).version !== FORMAT_VERSION) {
    return records;
  }
  const chargers = (data as FileContent).chargers;
  if (typeof chargers !== 'object' || chargers === null) {
    return records;
  }
  for (const [key, value] of Object.entries(chargers)) {
    const record = value as Partial<EnergyRecord> | null;
    const wh = record?.chargeWh;
    if (KEY.test(key) && validWh(wh)) {
      const house = record?.houseWh;
      records.set(key, validWh(house) ? { chargeWh: wh, houseWh: house } : { chargeWh: wh });
    }
  }
  return records;
}

export class EnergyStore {
  readonly #options: EnergyStoreOptions;
  readonly #dir: string;
  readonly #file: string;
  #records = new Map<string, EnergyRecord>();
  #dirty = false;
  #lastWrite: number | undefined;

  constructor(options: EnergyStoreOptions) {
    this.#options = options;
    this.#dir = join(options.storagePath, ENERGY_DIR);
    this.#file = join(this.#dir, ENERGY_FILE);
  }

  get path(): string {
    return this.#file;
  }

  /** Loads the file; a missing file is an empty store, a corrupt one is reported and ignored. */
  load(): void {
    let text: string;
    try {
      text = readFileSync(this.#file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        this.#options.onError('read', error);
      }
      return;
    }
    try {
      this.#records = parse(text);
    } catch (error) {
      this.#options.onError('read', error);
    }
  }

  get(key: string): EnergyRecord | undefined {
    return this.#records.get(key);
  }

  /** Records new totals; each field keeps the larger of the stored and the new value (the counters never go back). */
  set(key: string, record: EnergyRecord): void {
    if (!KEY.test(key) || !validWh(record.chargeWh)) {
      return;
    }
    const current = this.#records.get(key);
    const chargeWh = Math.max(current?.chargeWh ?? 0, record.chargeWh);
    const houses = [current?.houseWh, record.houseWh].filter(validWh);
    const houseWh = houses.length === 0 ? undefined : Math.max(...houses);
    if (current !== undefined && chargeWh === current.chargeWh && houseWh === current.houseWh) {
      return;
    }
    this.#records.set(key, houseWh === undefined ? { chargeWh } : { chargeWh, houseWh });
    this.#dirty = true;
  }

  /** Writes if something changed and the last write is at least 15 min old, or when `force` is set. */
  flush(force = false): boolean {
    if (!this.#dirty) {
      return false;
    }
    const now = this.#options.now();
    if (!force && this.#lastWrite !== undefined && now - this.#lastWrite < MIN_WRITE_INTERVAL_MS) {
      return false;
    }
    const wall = new Date((this.#options.wallClock ?? Date.now)()).toISOString();
    const content: FileContent = { version: FORMAT_VERSION, chargers: {} };
    for (const [key, record] of this.#records) {
      const rounded: EnergyRecord = { chargeWh: Math.round(record.chargeWh * 1000) / 1000 };
      if (record.houseWh !== undefined) {
        rounded.houseWh = Math.round(record.houseWh * 1000) / 1000;
      }
      content.chargers[key] = { ...rounded, updatedAt: wall };
    }
    const temporary = `${this.#file}.tmp`;
    try {
      mkdirSync(this.#dir, { recursive: true });
      const fd = openSync(temporary, 'w', 0o644);
      try {
        writeSync(fd, `${JSON.stringify(content, null, 2)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.#file);
    } catch (error) {
      this.#options.onError('write', error);
      // Retried at the next flush, not before the interval
      this.#lastWrite = now;
      return false;
    }
    this.#dirty = false;
    this.#lastWrite = now;
    return true;
  }
}
