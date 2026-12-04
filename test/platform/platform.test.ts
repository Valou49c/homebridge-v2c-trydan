import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { PlatformConfig } from 'homebridge';

import { CHARGING_SUBTYPE, PLUGGED_SUBTYPE } from '../../src/homekit/chargerAccessory.js';
import { V2CTrydanPlatform } from '../../src/platform.js';
import { PLATFORM_NAME } from '../../src/settings.js';
import { NetworkError } from '../../src/v2c/errors.js';
import { serialFromDeviceId, uuidSeed } from '../../src/v2c/identity.js';
import { parseRealTimeData } from '../../src/v2c/parseRealTimeData.js';
import type { RealTimeReading } from '../../src/v2c/types.js';
import { LOCAL_RESPONSES, fixtureBody } from '../fixtures/v2c/responses.js';
import type { LocalResponseFixture } from '../fixtures/v2c/responses.js';
import { FakePlatformAccessory, asPlatformAccessory, createApi, createLog, hap, readCharacteristic } from '../helpers/homebridge.js';
import { FakeClock, ScriptedClient } from '../helpers/scheduler.js';
import type { Step } from '../helpers/scheduler.js';

const C = hap.Characteristic;
const S = hap.Service;
const OFFLINE = new NetworkError('EHOSTUNREACH');

function readingFor(id: string | undefined, fixture: LocalResponseFixture = LOCAL_RESPONSES.realtimeCharging): RealTimeReading {
  const payload = JSON.parse(fixtureBody(fixture)) as Record<string, unknown>;
  if (id === undefined) {
    delete payload.ID;
  } else {
    payload.ID = id;
  }
  return parseRealTimeData(payload);
}

const uuidOf = (id: string) => hap.uuid.generate(uuidSeed(id));

function cached(name: string, id: string, context: Record<string, unknown>): FakePlatformAccessory {
  const accessory = new FakePlatformAccessory(name, uuidOf(id));
  accessory.context = context;
  return accessory;
}

function setup(chargers: { name: string; host: string }[], scripts: Record<string, Step[]>, cache: FakePlatformAccessory[] = [], language?: string) {
  const fake = createApi();
  const { log, entries, at } = createLog();
  const clock = new FakeClock();
  const clients = new Map<string, ScriptedClient>();
  const config: PlatformConfig = {
    platform: PLATFORM_NAME, name: 'V2C Trydan', chargers, pollIntervalSeconds: 10, ...(language === undefined ? {} : { language }),
  };
  const platform = new V2CTrydanPlatform(log, config, fake.api, {
    createClient: (host) => {
      const client = new ScriptedClient(scripts[host] ?? [OFFLINE]);
      clients.set(host, client);
      return client;
    },
    scheduler: clock,
    now: () => clock.now,
  });
  for (const accessory of cache) {
    platform.configureAccessory(asPlatformAccessory(accessory));
  }
  const launch = async () => {
    fake.emit('didFinishLaunching');
    await clock.advance(0);
  };
  return { fake, platform, entries, at, clock, clients, launch };
}

const GARAGE = { name: 'Garage', host: '192.0.2.10' };

describe('V2CTrydanPlatform discovery', () => {
  it('inactive with only invalid chargers: nothing started, cached accessories kept', async () => {
    const accessory = cached('Garage', 'DEVICE_1', { host: '192.0.2.10', name: 'Garage' });
    const { fake, at, launch } = setup([{ name: 'Garage', host: 'http://192.0.2.10' }], {}, [accessory]);
    assert.equal(fake.listeners.size, 0);
    await launch();
    assert.equal(at('warn').length, 1);
    assert.deepEqual(fake.unregistered, []);
    assert.deepEqual(fake.registered, []);
  });

  it('creates an accessory whose UUID is derived from the charger ID', async () => {
    const { fake, at, launch } = setup([GARAGE], { '192.0.2.10': [readingFor('DEVICE_1')] });
    await launch();
    assert.equal(fake.registered.length, 1);
    const accessory = fake.registered[0];
    assert.ok(accessory);
    assert.equal(accessory.UUID, uuidOf('DEVICE_1'));
    assert.equal(accessory.displayName, 'Garage');
    assert.deepEqual(accessory.context, { host: '192.0.2.10', name: 'Garage', serial: serialFromDeviceId('DEVICE_1') });
    assert.equal(accessory.category, hap.Categories.SENSOR);
    assert.equal(accessory.getService(S.AccessoryInformation)?.getCharacteristic(C.SerialNumber).value, serialFromDeviceId('DEVICE_1'));
    assert.ok(accessory.getServiceById(S.OccupancySensor, PLUGGED_SUBTYPE));
    assert.ok(at('info').includes('Garage: accessory created'));
  });

  it('language: same accessory UUID and name in every language, services named in it; an unknown value -> one warning, en', async () => {
    for (const [language, plugged] of [[undefined, 'Vehicle plugged in'], ['en', 'Vehicle plugged in'], ['fr', 'Véhicule branché'],
      ['es', 'Vehículo conectado'], ['de', 'Vehicle plugged in']] as const) {
      const { fake, at, launch } = setup([GARAGE], { '192.0.2.10': [readingFor('DEVICE_1')] }, [], language);
      await launch();
      const accessory = fake.registered[0];
      assert.ok(accessory);
      assert.equal(accessory.UUID, uuidOf('DEVICE_1'), String(language));
      assert.equal(accessory.displayName, 'Garage');
      assert.equal(accessory.getServiceById(S.OccupancySensor, PLUGGED_SUBTYPE)?.getCharacteristic(C.Name).value, plugged);
      assert.deepEqual(at('warn'), language === 'de'
        ? ['Invalid configuration: language (UNSUPPORTED_VALUE): this setting is ignored or corrected.'] : []);
    }
  });

  it('restores an accessory from the cache (same UUID), without registering a new one', async () => {
    const accessory = cached('Garage', 'DEVICE_1', { host: '192.0.2.10', name: 'Garage', serial: serialFromDeviceId('DEVICE_1') });
    const { fake, launch } = setup([GARAGE], { '192.0.2.10': [readingFor('DEVICE_1')] }, [accessory]);
    await launch();
    assert.deepEqual(fake.registered, []);
    assert.deepEqual(fake.unregistered, []);
    const charging = accessory.getServiceById(S.OccupancySensor, CHARGING_SUBTYPE);
    assert.ok(charging);
    assert.equal(await readCharacteristic(charging, C.OccupancyDetected), 1);
  });

  it('unreachable at startup with a cached accessory: kept, "No Response", never removed', async () => {
    const accessory = cached('Garage', 'DEVICE_1', { host: '192.0.2.10', name: 'Garage' });
    const { fake, at, clock, launch } = setup([GARAGE], { '192.0.2.10': [OFFLINE] }, [accessory]);
    await launch();
    assert.ok(at('info').includes('Garage: accessory restored from cache, waiting for the first reading'));
    const plugged = accessory.getServiceById(S.OccupancySensor, PLUGGED_SUBTYPE);
    assert.ok(plugged);
    await assert.rejects(readCharacteristic(plugged, C.OccupancyDetected), (error) => error === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await clock.advance(3_600_000);
    assert.deepEqual(fake.unregistered, []);
    assert.deepEqual(fake.registered, []);
  });

  it('IP and name changed for the same charger (same ID): same accessory kept, nothing removed', async () => {
    const accessory = cached('Old name', 'DEVICE_1', { host: '192.0.2.99', name: 'Old name', serial: serialFromDeviceId('DEVICE_1') });
    const renamed = { name: 'Garage', host: '192.0.2.10' };
    const { fake, launch } = setup([renamed], { '192.0.2.10': [readingFor('DEVICE_1')] }, [accessory]);
    await launch();
    assert.deepEqual(fake.unregistered, []);
    assert.deepEqual(fake.registered, []);
    assert.deepEqual(fake.updated, [accessory]);
    assert.equal(accessory.context.host, '192.0.2.10');
    assert.equal(accessory.context.name, 'Garage');
  });

  it('a charger really removed: its accessory is removed only after every configured charger was read', async () => {
    const kept = cached('Garage', 'DEVICE_1', { host: '192.0.2.10', name: 'Garage' });
    const removed = cached('Old carport', 'DEVICE_9', { host: '192.0.2.50', name: 'Old carport' });
    const carport = { name: 'Carport', host: '192.0.2.11' };
    const { fake, at, clock, launch } = setup([GARAGE, carport], {
      '192.0.2.10': [readingFor('DEVICE_1')],
      '192.0.2.11': [OFFLINE, readingFor('DEVICE_2')],
    }, [kept, removed]);
    await launch();
    assert.deepEqual(fake.unregistered, [], 'Carport not read yet: nothing removed');
    await clock.advance(20_000);
    assert.deepEqual(fake.unregistered, [removed]);
    assert.ok(at('info').includes('Accessory "Old carport" removed: it matches none of the configured chargers'));
    assert.equal(fake.registered.length, 1, 'Carport accessory created');
  });

  it('one configured charger unreachable: no accessory is ever removed', async () => {
    const other = cached('Unknown', 'DEVICE_9', { host: '192.0.2.50', name: 'Unknown' });
    const carport = { name: 'Carport', host: '192.0.2.11' };
    const { fake, clock, launch } = setup([GARAGE, carport], {
      '192.0.2.10': [readingFor('DEVICE_1')],
      '192.0.2.11': [OFFLINE],
    }, [other]);
    await launch();
    await clock.advance(3_600_000);
    assert.deepEqual(fake.unregistered, []);
  });

  it('provisional accessory of another charger: the right one is used, the other removed after discovery', async () => {
    const wrong = cached('Garage', 'DEVICE_9', { host: '192.0.2.10', name: 'Garage' });
    const { fake, launch } = setup([GARAGE], { '192.0.2.10': [readingFor('DEVICE_1')] }, [wrong]);
    await launch();
    assert.equal(fake.registered.length, 1);
    assert.equal(fake.registered[0]?.UUID, uuidOf('DEVICE_1'));
    assert.deepEqual(fake.unregistered, [wrong]);
  });

  it('the same charger configured twice (two hosts): the second entry is ignored', async () => {
    const alias = { name: 'Garage alias', host: 'trydan.local' };
    const { fake, at, clients, clock, launch } = setup([GARAGE, alias], {
      '192.0.2.10': [readingFor('DEVICE_1')],
      'trydan.local': [readingFor('DEVICE_1')],
    });
    await launch();
    assert.equal(fake.registered.length, 1);
    assert.ok(at('warn').includes('Garage alias: same charger as "Garage"; this entry is ignored'));
    const calls = clients.get('trydan.local')?.calls;
    await clock.advance(60_000);
    assert.equal(clients.get('trydan.local')?.calls, calls, 'its poller is stopped');
  });

  it('a reading without ID: one warning, no accessory', async () => {
    const { fake, at, clock, launch } = setup([GARAGE], { '192.0.2.10': [readingFor(undefined)] });
    await launch();
    await clock.advance(30_000);
    assert.deepEqual(fake.registered, []);
    assert.deepEqual(at('warn'), ['Garage: the charger did not report an identifier; its accessory cannot be created']);
  });
});

describe('V2CTrydanPlatform runtime', () => {
  it('onGet reads the cache only, and reports "No Response" once stale', async () => {
    const { fake, clients, clock, launch } = setup([GARAGE], { '192.0.2.10': [readingFor('DEVICE_1'), OFFLINE] });
    await launch();
    const charging = fake.registered[0]?.getServiceById(S.OccupancySensor, CHARGING_SUBTYPE);
    assert.ok(charging);
    const calls = clients.get('192.0.2.10')?.calls;
    assert.equal(await readCharacteristic(charging, C.OccupancyDetected), 1);
    assert.equal(clients.get('192.0.2.10')?.calls, calls, 'onGet does not touch the network');
    await clock.advance(40_000);
    assert.equal(await readCharacteristic(charging, C.OccupancyDetected), 1, 'still fresh beyond 3 intervals');
    await clock.advance(50_000);
    assert.equal(await readCharacteristic(charging, C.OccupancyDetected), 1, 'still fresh at 90 s');
    await clock.advance(1);
    await assert.rejects(readCharacteristic(charging, C.OccupancyDetected), (error) => error === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  });

  it('shutdown stops every poller', async () => {
    const { fake, clients, clock, launch } = setup([GARAGE], { '192.0.2.10': [readingFor('DEVICE_1')] });
    await launch();
    fake.emit('shutdown');
    const calls = clients.get('192.0.2.10')?.calls;
    assert.equal(clock.pending, 0);
    await clock.advance(600_000);
    assert.equal(clients.get('192.0.2.10')?.calls, calls);
  });

  it('logs never contain the charger ID, and the host only at debug level', async () => {
    const { entries, clock, launch } = setup([GARAGE], {
      '192.0.2.10': [readingFor('DEVICE_1', LOCAL_RESPONSES.realtimeDisconnected), OFFLINE, readingFor('DEVICE_1')],
    });
    await launch();
    await clock.advance(40_000);
    assert.ok(entries.length > 3);
    for (const entry of entries) {
      assert.ok(!entry.message.includes('DEVICE_1'), entry.message);
      assert.ok(!entry.message.includes('SSID'), entry.message);
      if (entry.level !== 'debug') {
        assert.ok(!entry.message.includes('192.0.2.10'), entry.message);
      }
    }
  });
});
