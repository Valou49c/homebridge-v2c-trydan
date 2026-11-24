import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { serialFromDeviceId, uuidSeed } from '../../src/v2c/identity.js';

describe('accessory identity', () => {
  it('uuid seed is prefixed with the plugin name', () => {
    assert.equal(uuidSeed('DEVICE_1'), 'homebridge-v2c-trydan:DEVICE_1');
  });

  it('serial number is a 10-char hex hash, stable, never the raw ID', () => {
    const serial = serialFromDeviceId('DEVICE_1');
    assert.match(serial, /^[0-9A-F]{10}$/);
    assert.equal(serialFromDeviceId('DEVICE_1'), serial);
    assert.notEqual(serialFromDeviceId('DEVICE_2'), serial);
    assert.ok(!serial.includes('DEVICE'));
  });
});
