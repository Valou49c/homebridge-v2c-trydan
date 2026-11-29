// No charger configured: the cached accessories (HomeKit and Matter) are removed at launch; chargers that are all
// invalid (a typing error) remove nothing.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { MatterAccessory, PlatformConfig } from 'homebridge';

import { CHARGER_OUTLET_UUID_SUFFIX } from '../../src/matter/chargerOutlet.js';
import { HOUSE_UUID_SUFFIX } from '../../src/matter/energySensor.js';
import { V2CTrydanPlatform } from '../../src/platform.js';
import { PLATFORM_NAME } from '../../src/settings.js';
import { uuidSeed } from '../../src/v2c/identity.js';
import { FakePlatformAccessory, asPlatformAccessory, createApi, createLog, hap } from '../helpers/homebridge.js';
import { FakeMatter } from '../helpers/matter.js';
import { flush } from '../helpers/scheduler.js';

function cachedMatter(matter: FakeMatter, suffix: string, displayName: string): MatterAccessory {
  const clusters = { electricalPowerMeasurement: { activePower: 0, voltage: null, activeCurrent: null } };
  return matter.seedCache({
    UUID: hap.uuid.generate(uuidSeed('DEVICE_1') + suffix), displayName, deviceType: matter.deviceTypes.ElectricalSensor,
    serialNumber: 'SERIAL_1', manufacturer: 'V2C', model: 'Trydan', context: {}, clusters,
  } as never, clusters);
}

function setup(chargers: unknown, options: { matterEnabled?: boolean; versionOk?: boolean } = {}) {
  const matter = new FakeMatter();
  const fake = createApi({ matter, matterEnabled: options.matterEnabled, versionOk: options.versionOk });
  const { log, at } = createLog();
  const config: PlatformConfig = { platform: PLATFORM_NAME, name: 'V2C Trydan', ...(chargers === undefined ? {} : { chargers }) };
  const platform = new V2CTrydanPlatform(log, config, fake.api);
  const hapCached = [
    new FakePlatformAccessory('Garage', hap.uuid.generate(uuidSeed('DEVICE_1'))),
    new FakePlatformAccessory('Carport', hap.uuid.generate(uuidSeed('DEVICE_2'))),
  ];
  for (const accessory of hapCached) {
    platform.configureAccessory(asPlatformAccessory(accessory));
  }
  const matterCached = [cachedMatter(matter, CHARGER_OUTLET_UUID_SUFFIX, 'Charger'), cachedMatter(matter, HOUSE_UUID_SUFFIX, 'House')];
  for (const accessory of matterCached) {
    platform.configureMatterAccessory(accessory);
  }
  return { fake, at, matter, platform, hapCached, matterCached };
}

describe('V2CTrydanPlatform without any charger', () => {
  for (const [label, chargers] of [['chargers absent', undefined], ['chargers empty', []]] as const) {
    it(`${label}: every cached HomeKit and Matter accessory removed at launch, one info line without ID`, async () => {
      const { fake, at, matter, platform, hapCached, matterCached } = setup(chargers);
      assert.equal(fake.unregistered.length, 0, 'nothing before didFinishLaunching');
      assert.equal(matter.unregistered.length, 0);
      fake.emit('didFinishLaunching');
      await flush();
      assert.deepEqual(fake.unregistered, hapCached);
      assert.deepEqual(matter.unregistered.map((accessory) => accessory.UUID).sort(), matterCached.map((accessory) => accessory.UUID).sort());
      assert.equal(platform.accessories.size, 0);
      assert.deepEqual(at('info'), ['No charger configured: 4 cached accessories removed (2 HomeKit, 2 Matter)']);
      assert.ok(!at('info').some((line) => line.includes('DEVICE')));
      assert.deepEqual(matter.registered, [], 'nothing registered');
    });
  }

  it('Matter disabled on the bridge, or Homebridge older than 2.5.0: only the HomeKit accessories are removed', async () => {
    for (const options of [{ matterEnabled: false }, { versionOk: false }]) {
      const { fake, at, matter } = setup([], options);
      fake.emit('didFinishLaunching');
      await flush();
      assert.equal(fake.unregistered.length, 2);
      assert.deepEqual(matter.unregistered, []);
      assert.deepEqual(at('info'), ['No charger configured: 2 cached accessories removed (2 HomeKit, 0 Matter)']);
    }
  });

  it('nothing cached: no info line, only the warning', async () => {
    const fake = createApi({ matter: new FakeMatter() });
    const { log, at } = createLog();
    new V2CTrydanPlatform(log, { platform: PLATFORM_NAME, name: 'V2C Trydan', chargers: [] }, fake.api);
    fake.emit('didFinishLaunching');
    await flush();
    assert.deepEqual(at('info'), []);
    assert.equal(at('warn').length, 1);
  });

  for (const [label, chargers] of [['all chargers invalid', [{ name: 'Garage', host: 'http://bad' }, { host: '192.0.2.10' }]],
    ['chargers not a list', { name: 'Garage' }]] as const) {
    it(`${label}: nothing removed (HomeKit or Matter), a warning that says how to remove them`, async () => {
      const { fake, at, matter, platform } = setup(chargers);
      fake.emit('didFinishLaunching');
      await flush();
      assert.deepEqual(fake.unregistered, []);
      assert.deepEqual(matter.unregistered, []);
      assert.equal(platform.accessories.size, 2);
      assert.deepEqual(at('info'), []);
      const warnings = at('warn');
      assert.equal(warnings.length, 1);
      assert.match(warnings[0] ?? '', /stays inactive.*Cached accessories are kept; to remove them, empty the chargers list\./);
    });
  }
});
