// Robustness review: charger restarts around a command, long outages, partial or foreign
// RealTimeData during a command, onGet during an outage, and nothing that grows per reading.
// Simulated clock, fake charger: no network.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { PlatformConfig } from 'homebridge';

import { CONTROL_SUBTYPE, PLUGGED_SUBTYPE } from '../../src/homekit/chargerAccessory.js';
import { V2CTrydanPlatform } from '../../src/platform.js';
import { ChargerPoller, MIN_STALE_AFTER_MS } from '../../src/polling/poller.js';
import type { PollerLogger } from '../../src/polling/poller.js';
import { PLATFORM_NAME } from '../../src/settings.js';
import { NetworkError } from '../../src/v2c/errors.js';
import type { WriteResult } from '../../src/v2c/localClient.js';
import type { RealTimeReading } from '../../src/v2c/types.js';
import { createApi, createLog, hap, readCharacteristic, writeCharacteristic } from '../helpers/homebridge.js';
import { FakeCharger, FakeClock, ScriptedClient } from '../helpers/scheduler.js';

const C = hap.Characteristic;
const S = hap.Service;
const NO_RESPONSE = (error: unknown) => error === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;
const INTERVAL = 10_000;

/** A charger that "restarts" (goes offline) right after answering a write, when asked to. */
class RestartingCharger extends FakeCharger {
  restartOnWrite = false;

  override async setPaused(paused: boolean): Promise<WriteResult> {
    const result = await super.setPaused(paused);
    if (this.restartOnWrite) {
      this.offline = true;
    }
    return result;
  }
}

function setup() {
  const fake = createApi();
  const { log, at } = createLog();
  const clock = new FakeClock();
  const charger = new RestartingCharger();
  const config: PlatformConfig = {
    platform: PLATFORM_NAME, name: 'V2C Trydan', chargers: [{ name: 'Garage', host: '192.0.2.10', enableControl: true }], pollIntervalSeconds: 10,
  };
  const platform = new V2CTrydanPlatform(log, config, fake.api, { createClient: () => charger, scheduler: clock, now: () => clock.now });
  const launch = async () => {
    fake.emit('didFinishLaunching');
    await clock.advance(0);
  };
  const service = (type: typeof S.Outlet | typeof S.OccupancySensor, subtype: string) => {
    const found = fake.registered[0]?.getServiceById(type, subtype);
    assert.ok(found, 'service exists');
    return found;
  };
  const outlet = () => service(S.Outlet, CONTROL_SUBTYPE);
  const plugged = () => service(S.OccupancySensor, PLUGGED_SUBTYPE);
  return { fake, platform, at, clock, charger, launch, outlet, plugged };
}

describe('Robustness: the charger restarts during a command', () => {
  it('during the write (not applied): refused, offline then back, no retry; a new command works afterwards', async () => {
    const { at, clock, charger, launch, outlet } = setup();
    await launch();
    charger.writeError = new NetworkError('ECONNRESET');
    charger.offline = true;
    await assert.rejects(writeCharacteristic(outlet(), C.On, false), NO_RESPONSE);
    assert.equal(await readCharacteristic(outlet(), C.On), true, 'cached value shown again');
    assert.ok(at('warn').some((line) => line.startsWith('Garage: pause failed (') && line.endsWith('); not retried')));
    await clock.advance(MIN_STALE_AFTER_MS + 10_000);
    assert.ok(at('warn').some((line) => line.startsWith('Garage: charger unreachable, now offline')));
    charger.writeError = undefined;
    charger.offline = false; // restarted, nothing applied
    await clock.advance(60_000);
    assert.ok(at('info').includes('Garage: charger back online'));
    assert.deepEqual(charger.writes, [true], 'never retried');
    await writeCharacteristic(outlet(), C.On, false);
    await clock.advance(0);
    assert.deepEqual(charger.writes, [true, true]);
    assert.ok(at('info').includes('Garage: pause confirmed'));
    assert.equal(await readCharacteristic(outlet(), C.On), false);
  });

  it('during the write (applied, answer lost): the late transition is labelled as the unconfirmed command', async () => {
    const { at, clock, charger, launch, outlet } = setup();
    await launch();
    charger.writeError = new NetworkError('ECONNRESET');
    await assert.rejects(writeCharacteristic(outlet(), C.On, false), NO_RESPONSE);
    charger.writeError = undefined;
    charger.paused = 1; // the charger had applied it before its answer was lost
    await clock.advance(10_000);
    assert.ok(at('info').includes('Garage: charge paused (unconfirmed HomeKit command, applied late)'));
    assert.ok(!at('info').some((line) => line.includes('not requested by HomeKit')));
    assert.equal(await readCharacteristic(outlet(), C.On), false);
    assert.deepEqual(charger.writes, [true]);
  });

  it('during the verification: "could not be read back", outlet back to the cached value, then the real state once back', async () => {
    const { at, clock, charger, launch, outlet } = setup();
    await launch();
    charger.ignoreWrites = true; // the restart swallows it for now
    charger.restartOnWrite = true;
    await writeCharacteristic(outlet(), C.On, false);
    await clock.advance(6000);
    assert.ok(at('warn').some((line) => line.startsWith('Garage: pause not confirmed: the charger could not be read back (')));
    assert.equal(await readCharacteristic(outlet(), C.On), true, 'cached value (not paused) shown again');
    charger.restartOnWrite = false;
    charger.offline = false;
    charger.paused = 1; // applied after the restart
    await clock.advance(60_000);
    assert.ok(at('info').includes('Garage: charge paused (unconfirmed HomeKit command, applied late)'));
    assert.equal(await readCharacteristic(outlet(), C.On), false);
    assert.deepEqual(charger.writes, [true], 'never retried');
  });

  it('an unconfirmed command is only recognized once and within 60 s', async () => {
    const { at, clock, charger, launch, outlet } = setup();
    await launch();
    charger.ignoreWrites = true;
    await writeCharacteristic(outlet(), C.On, false);
    await clock.advance(6000);
    assert.ok(at('warn').some((line) => line.startsWith('Garage: pause not confirmed after 4 read(s)')));
    await clock.advance(120_000);
    charger.paused = 1; // much later: someone else paused it
    await clock.advance(10_000);
    assert.ok(at('info').includes('Garage: charge paused (not requested by HomeKit or Matter)'));
  });
});

describe('Robustness: long network outage (more than one hour)', () => {
  it('one attempt per interval, a single timer at any time, one warning, clean return', async () => {
    const { at, clock, charger, launch, plugged } = setup();
    await launch();
    const readsBefore = charger.reads;
    charger.offline = true;
    for (let minute = 0; minute < 120; minute++) {
      await clock.advance(60_000);
      assert.equal(clock.pending, 1, `exactly one pending timer at minute ${minute}`);
    }
    const outageReads = charger.reads - readsBefore;
    assert.equal(outageReads, 720, 'one read every 10 s, no backoff');
    assert.ok(clock.delays.every((delay) => delay === 0 || delay === INTERVAL || delay > MIN_STALE_AFTER_MS), 'no backoff delay');
    assert.equal(at('warn').filter((line) => line.includes('now offline')).length, 1);
    await assert.rejects(readCharacteristic(plugged(), C.OccupancyDetected), NO_RESPONSE);

    charger.offline = false;
    await clock.advance(INTERVAL);
    assert.deepEqual(at('info').filter((line) => line === 'Garage: charger back online'), ['Garage: charger back online']);
    const delaysAfter = clock.delays.length;
    await clock.advance(30_000);
    assert.deepEqual(clock.delays.slice(delaysAfter), [INTERVAL, INTERVAL, INTERVAL], 'normal interval');
    assert.equal(await readCharacteristic(plugged(), C.OccupancyDetected), C.OccupancyDetected.OCCUPANCY_DETECTED);
    assert.equal(clock.pending, 1);
  });
});

describe('Robustness: onGet during an outage', () => {
  it('values while fresh, "No Response" beyond 90 s (sensors and outlet), commands refused, values again once back', async () => {
    const { clock, charger, launch, outlet, plugged } = setup();
    await launch();
    charger.offline = true;
    await clock.advance(3 * INTERVAL + 1);
    assert.equal(await readCharacteristic(plugged(), C.OccupancyDetected), C.OccupancyDetected.OCCUPANCY_DETECTED, 'beyond 3 intervals: still shown');
    await clock.advance(MIN_STALE_AFTER_MS - 3 * INTERVAL - 1);
    assert.equal(await readCharacteristic(plugged(), C.OccupancyDetected), C.OccupancyDetected.OCCUPANCY_DETECTED, 'exactly 90 s: still fresh');
    await clock.advance(1);
    await assert.rejects(readCharacteristic(plugged(), C.OccupancyDetected), NO_RESPONSE);
    await assert.rejects(readCharacteristic(outlet(), C.On), NO_RESPONSE);
    await assert.rejects(readCharacteristic(outlet(), C.OutletInUse), NO_RESPONSE);
    await clock.advance(3_600_000);
    await assert.rejects(readCharacteristic(plugged(), C.OccupancyDetected), NO_RESPONSE);
    await assert.rejects(writeCharacteristic(outlet(), C.On, false), NO_RESPONSE);
    assert.deepEqual(charger.writes, []);
    charger.offline = false;
    await clock.advance(INTERVAL);
    assert.equal(await readCharacteristic(plugged(), C.OccupancyDetected), C.OccupancyDetected.OCCUPANCY_DETECTED);
    assert.equal(await readCharacteristic(outlet(), C.On), true);
  });

  it('a charger answering one read in two never shows "No Response" and logs no warning', async () => {
    const { at, clock, charger, launch, plugged } = setup();
    await launch();
    for (let i = 0; i < 90; i++) {
      charger.offline = i % 2 === 0;
      await clock.advance(INTERVAL);
      assert.equal(await readCharacteristic(plugged(), C.OccupancyDetected), C.OccupancyDetected.OCCUPANCY_DETECTED);
    }
    assert.deepEqual(at('warn'), []);
    assert.ok(!at('info').includes('Garage: charger back online'));
  });
});

describe('Robustness: partial or foreign RealTimeData during a command', () => {
  it('read-back without Paused (required field): unusable, "could not be read back", no retry; recovers when complete', async () => {
    const { at, clock, charger, launch, outlet } = setup();
    await launch();
    charger.ignoreWrites = true;
    charger.restartOnWrite = false;
    const realSetPaused = charger.setPaused.bind(charger);
    charger.setPaused = async (paused) => {
      const result = await realSetPaused(paused);
      charger.omit = ['Paused'];
      return result;
    };
    await writeCharacteristic(outlet(), C.On, false);
    await clock.advance(6000);
    assert.ok(at('warn').some((line) => line.startsWith('Garage: pause not confirmed: the charger could not be read back (')));
    assert.equal(await readCharacteristic(outlet(), C.On), true);
    charger.omit = [];
    await clock.advance(30_000);
    assert.equal(await readCharacteristic(outlet(), C.On), true);
    assert.deepEqual(charger.writes, [true]);
  });

  it('read-back with an unexpected Paused value: not confirmed, warning once, outlet "No Response" until a valid value', async () => {
    const { at, clock, charger, launch, outlet, plugged } = setup();
    await launch();
    charger.ignoreWrites = true;
    const realSetPaused = charger.setPaused.bind(charger);
    charger.setPaused = async (paused) => {
      const result = await realSetPaused(paused);
      charger.patch = { Paused: 2 };
      return result;
    };
    await writeCharacteristic(outlet(), C.On, false);
    await clock.advance(30_000);
    assert.ok(at('warn').some((line) => line === 'Garage: pause not confirmed after 4 read(s) (charge is in an unknown state); not retried'));
    assert.equal(at('warn').filter((line) => line.includes('unexpected value for field Paused')).length, 1);
    await assert.rejects(readCharacteristic(outlet(), C.On), NO_RESPONSE);
    assert.equal(await readCharacteristic(plugged(), C.OccupancyDetected), C.OccupancyDetected.OCCUPANCY_DETECTED, 'sensors unaffected');
    charger.patch = {};
    await clock.advance(INTERVAL);
    assert.equal(await readCharacteristic(outlet(), C.On), true);
    assert.deepEqual(charger.writes, [true]);
  });

  it('another firmware (new version, unknown fields) during a command: confirmed normally', async () => {
    const { at, clock, charger, fake, launch, outlet } = setup();
    await launch();
    charger.patch = { FirmwareVersion: '3.0.0', NewFieldFromFirmware3: 42, AnotherOne: 'x' };
    await writeCharacteristic(outlet(), C.On, false);
    await clock.advance(0);
    assert.ok(at('info').includes('Garage: pause confirmed'));
    assert.deepEqual(at('warn'), []);
    const info = fake.registered[0]?.getService(S.AccessoryInformation);
    assert.equal(info?.getCharacteristic(C.FirmwareRevision).value, '3.0.0');
  });
});

describe('Robustness: nothing grows with the number of readings', () => {
  it('10,000 polls with a parse warning each: one warning line, one timer, one accessory, no cache update per reading', async () => {
    const { at, clock, charger, fake, platform, launch } = setup();
    charger.patch = { LightLED: 'bad' };
    await launch();
    const updatedAfterLaunch = fake.updated.length;
    await clock.advance(10_000 * INTERVAL);
    assert.ok(charger.reads >= 10_000);
    assert.equal(at('warn').filter((line) => line.includes('unexpected value for field LightLED')).length, 1);
    assert.equal(clock.pending, 1);
    assert.equal(platform.accessories.size, 1);
    assert.equal(fake.registered.length, 1);
    assert.equal(fake.updated.length, updatedAfterLaunch);
  });

  it('stop() then start() while a read is in flight: the old read never adds a second polling chain', async () => {
    const clock = new FakeClock();
    let release: ((reading: RealTimeReading) => void) | undefined;
    const reading = new FakeCharger().reading();
    const client = new ScriptedClient([() => new Promise<RealTimeReading>((resolve) => {
      release = resolve;
    }), reading]);
    const log: PollerLogger = { info: () => undefined, warn: () => undefined, debug: () => undefined };
    const poller = new ChargerPoller({ name: 'Garage', host: '192.0.2.10', client, intervalMs: INTERVAL, log, scheduler: clock, now: () => clock.now });
    poller.start();
    await clock.advance(0);
    assert.ok(release, 'first read in flight');
    poller.stop();
    poller.start();
    await clock.advance(0);
    assert.equal(clock.pending, 1);
    release(reading);
    await clock.advance(0);
    assert.equal(clock.pending, 1, 'still a single chain');
    await clock.advance(10 * INTERVAL);
    assert.equal(client.calls, 12);
  });
});
