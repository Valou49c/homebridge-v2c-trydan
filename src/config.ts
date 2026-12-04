// Plugin configuration (ADR 0001: local HTTP, no API key).
// { "platform": "V2CTrydan", "name": "V2C Trydan", "language": "en",
//   "chargers": [ { "name": "Garage", "host": "<charger-ip>", "enableControl": false, "enableLockControl": false,
//                   "enableScheduleControl": false, "enableEnergy": false, "enableHousePower": false, "showSchedule": false } ],
//   "pollIntervalSeconds": 10 }

import { DEFAULT_LANGUAGE, isLanguage } from './i18n.js';
import type { Language } from './i18n.js';
import { V2cConfigError } from './v2c/errors.js';
import { isValidHost } from './v2c/localClient.js';

export const DEFAULT_POLL_INTERVAL_S = 10;
export const MIN_POLL_INTERVAL_S = 5;
export const MAX_POLL_INTERVAL_S = 300;

export interface ChargerConfig {
  name: string;
  host: string;
  /** Allows HomeKit to pause and resume the charge (ADR 0002). False by default. */
  enableControl: boolean;
  /** Adds the lock "Charger lock" (Locked, ADR 0004). False by default. */
  enableLockControl: boolean;
  /** Adds the switch "Charge now" (Timer inverted: on = Timer 0, ADR 0004). False by default. */
  enableScheduleControl: boolean;
  /** Exposes the charging power and energy over Matter (needs Matter on the bridge). False by default. */
  enableEnergy: boolean;
  /**
   * Adds the Matter sensor "House" (house without the car; needs the V2C clamp meter). Only with enableEnergy.
   * False by default.
   */
  enableHousePower: boolean;
  /** Adds the read-only HomeKit sensor "Charging scheduled" (the charger's Timer setting). False by default. */
  showSchedule: boolean;
}

export interface PluginConfig {
  /** Valid chargers only; invalid entries are reported in `errors` and skipped */
  chargers: ChargerConfig[];
  pollIntervalSeconds: number;
  /** Names of the accessories and services created from now on ("en" by default); logs stay in English */
  language: Language;
}

export interface ConfigParseResult {
  config: PluginConfig;
  errors: V2cConfigError[];
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseFlag(raw: unknown, field: string, errors: V2cConfigError[]): boolean {
  if (raw === undefined) {
    return false;
  }
  if (typeof raw === 'boolean') {
    return raw;
  }
  errors.push(new V2cConfigError(field, 'INVALID_TYPE'));
  return false;
}

function parseCharger(raw: unknown, index: number, errors: V2cConfigError[]): ChargerConfig | undefined {
  const path = `chargers[${index}]`;
  if (!isRecord(raw)) {
    errors.push(new V2cConfigError(path, 'INVALID_TYPE'));
    return undefined;
  }
  let valid = true;

  const name = raw.name;
  if (name === undefined) {
    errors.push(new V2cConfigError(`${path}.name`, 'MISSING'));
    valid = false;
  } else if (typeof name !== 'string' || name.trim() === '') {
    errors.push(new V2cConfigError(`${path}.name`, 'INVALID_TYPE'));
    valid = false;
  }

  const host = raw.host;
  if (host === undefined) {
    errors.push(new V2cConfigError(`${path}.host`, 'MISSING'));
    valid = false;
  } else if (typeof host !== 'string') {
    errors.push(new V2cConfigError(`${path}.host`, 'INVALID_TYPE'));
    valid = false;
  } else if (!isValidHost(host.trim())) {
    errors.push(new V2cConfigError(`${path}.host`, 'INVALID_HOST'));
    valid = false;
  }

  // Optional flags: anything but true/false is reported and treated as false
  const enableControl = parseFlag(raw.enableControl, `${path}.enableControl`, errors);
  const enableLockControl = parseFlag(raw.enableLockControl, `${path}.enableLockControl`, errors);
  const enableScheduleControl = parseFlag(raw.enableScheduleControl, `${path}.enableScheduleControl`, errors);
  const enableEnergy = parseFlag(raw.enableEnergy, `${path}.enableEnergy`, errors);
  const enableHousePower = parseFlag(raw.enableHousePower, `${path}.enableHousePower`, errors);
  const showSchedule = parseFlag(raw.showSchedule, `${path}.showSchedule`, errors);

  if (!valid || typeof name !== 'string' || typeof host !== 'string') {
    return undefined;
  }
  return {
    name: name.trim(), host: host.trim(), enableControl, enableLockControl, enableScheduleControl, enableEnergy, enableHousePower, showSchedule,
  };
}


function parsePollInterval(raw: unknown, errors: V2cConfigError[]): number {
  if (raw === undefined) {
    return DEFAULT_POLL_INTERVAL_S;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    errors.push(new V2cConfigError('pollIntervalSeconds', 'INVALID_TYPE'));
    return DEFAULT_POLL_INTERVAL_S;
  }
  if (raw < MIN_POLL_INTERVAL_S || raw > MAX_POLL_INTERVAL_S) {
    errors.push(new V2cConfigError('pollIntervalSeconds', 'OUT_OF_RANGE'));
    return Math.min(MAX_POLL_INTERVAL_S, Math.max(MIN_POLL_INTERVAL_S, raw));
  }
  return raw;
}

function parseLanguage(raw: unknown, errors: V2cConfigError[]): Language {
  if (raw === undefined) {
    return DEFAULT_LANGUAGE;
  }
  if (typeof raw !== 'string') {
    errors.push(new V2cConfigError('language', 'INVALID_TYPE'));
    return DEFAULT_LANGUAGE;
  }
  if (!isLanguage(raw)) {
    errors.push(new V2cConfigError('language', 'UNSUPPORTED_VALUE'));
    return DEFAULT_LANGUAGE;
  }
  return raw;
}

/**
 * Validates the platform configuration. Never throws: invalid entries are skipped and reported
 * as V2cConfigError (field path and short reason, never the value entered).
 */
export function parseConfig(raw: unknown): ConfigParseResult {
  const errors: V2cConfigError[] = [];
  if (!isRecord(raw)) {
    errors.push(new V2cConfigError('(config)', 'INVALID_TYPE'));
    return { config: { chargers: [], pollIntervalSeconds: DEFAULT_POLL_INTERVAL_S, language: DEFAULT_LANGUAGE }, errors };
  }

  const chargers: ChargerConfig[] = [];
  const rawChargers = raw.chargers;
  if (rawChargers === undefined) {
    errors.push(new V2cConfigError('chargers', 'MISSING'));
  } else if (!Array.isArray(rawChargers)) {
    errors.push(new V2cConfigError('chargers', 'INVALID_TYPE'));
  } else {
    const seenHosts = new Set<string>();
    rawChargers.forEach((entry: unknown, index) => {
      const charger = parseCharger(entry, index, errors);
      if (charger === undefined) {
        return;
      }
      const key = charger.host.toLowerCase();
      if (seenHosts.has(key)) {
        errors.push(new V2cConfigError(`chargers[${index}].host`, 'DUPLICATE_HOST'));
        return;
      }
      seenHosts.add(key);
      chargers.push(charger);
    });
  }

  const pollIntervalSeconds = parsePollInterval(raw.pollIntervalSeconds, errors);
  const language = parseLanguage(raw.language, errors);
  return { config: { chargers, pollIntervalSeconds, language }, errors };
}
