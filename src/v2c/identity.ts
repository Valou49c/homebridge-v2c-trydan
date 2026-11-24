// Stable accessory identity derived from the charger ID, which survives IP changes.
// The raw ID is personal data: only derived values leave this module.

import { createHash } from 'node:crypto';

const PREFIX = 'homebridge-v2c-trydan:';

/** Seed for `api.hap.uuid.generate()`: 'homebridge-v2c-trydan:' + ID. */
export function uuidSeed(deviceId: string): string {
  return PREFIX + deviceId;
}

/** HomeKit SerialNumber: 10 hex characters of SHA-256('homebridge-v2c-trydan:' + ID), never the raw ID. */
export function serialFromDeviceId(deviceId: string): string {
  return createHash('sha256').update(PREFIX + deviceId).digest('hex').slice(0, 10).toUpperCase();
}
