// Platform with enableControl: outlet exposure, write path only from HomeKit onSet.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { PlatformConfig } from 'homebridge';

import { CHARGE_NOW_SUBTYPE, CHARGING_SUBTYPE, CONTROL_SUBTYPE, LOCK_SUBTYPE, SCHEDULE_SUBTYPE } from '../../src/homekit/chargerAccessory.js';
import { V2CTrydanPlatform, commandsOf } from '../../src/platform.js';
import { parseConfig } from '../../src/config.js';
import { PLATFORM_NAME } from '../../src/settings.js';
import { uuidSeed } from '../../src/v2c/identity.js';
import { FakePlatformAccessory, asPlatformAccessory, createApi, createLog, hap, readCharacteristic, writeCharacteristic } from '../helpers/homebridge.js';
import { FakeCharger, FakeClock } from '../helpers/scheduler.js';

const C = hap.Characteristic;
const S = hap.Service;

function setup(enableControl: boolean | undefined, cache: FakePlatformAccessory[] = [], extra: Record<string, unknown> = {}) {
  const fake = createApi();
  const { log, at, entries } = createLog();
  const clock = new FakeClock();
  const charger = new FakeCharger();
  const created: { host: string; allowWrites: boolean }[] = [];
  const entry: Record<string, unknown> = { name: 'Garage', host: '192.0.2.10', ...extra };
  if (enableControl !== undefined) {
    entry.enableControl = enableControl;
  }
  const config: PlatformConfig = { platform: PLATFORM_NAME, name: 'V2C Trydan', chargers: [entry], pollIntervalSeconds: 10 };
  const platform = new V2CTrydanPlatform(log, config, fake.api, {
    createClient: (host, options) => {
      created.push({ host, allowWrites: options.allowWrites });
      return charger;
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
  const outlet = () => fake.registered.concat(cache)[0]?.getServiceById(S.Outlet, CONTROL_SUBTYPE);
  return { fake, at, entries, clock, charger, created, launch, outlet };
}

describe('V2CTrydanPlatform with enableControl off (default)', () => {
  for (const value of [undefined, false]) {
    it(`enableControl ${String(value)}: read-only client, no outlet, no write ever`, async () => {
      const { charger, created, clock, launch, outlet } = setup(value);
      await launch();
      await clock.advance(120_000);
      assert.deepEqual(created, [{ host: '192.0.2.10', allowWrites: false }]);
      assert.equal(outlet(), undefined);
      assert.deepEqual(charger.writes, []);
    });
  }

  it('true -> false: the cached outlet is removed, not the accessory', async () => {
    const cached = new FakePlatformAccessory('Garage', hap.uuid.generate(uuidSeed('DEVICE_1')));
    cached.context = { host: '192.0.2.10', name: 'Garage' };
    cached.addService(S.Outlet, 'Recharge autorisée', CONTROL_SUBTYPE);
    const { fake, at, launch, charger } = setup(false, [cached]);
    await launch();
    assert.equal(cached.getServiceById(S.Outlet, CONTROL_SUBTYPE), undefined);
    assert.ok(at('info').includes('Garage: "Recharge autorisée" removed (enableControl is off)'));
    assert.deepEqual(fake.unregistered, []);
    assert.ok(fake.updated.includes(cached));
    assert.deepEqual(charger.writes, []);
  });
});

describe('V2CTrydanPlatform: write-capable client and enabled commands per option (ADR 0004)', () => {
  it('commandsOf: one command per option, nothing by default', () => {
    const of = (entry: Record<string, unknown>) => {
      const charger = parseConfig({ chargers: [{ name: 'Garage', host: '192.0.2.10', ...entry }] }).config.chargers[0];
      assert.ok(charger);
      return [...commandsOf(charger)];
    };
    assert.deepEqual(of({}), []);
    assert.deepEqual(of({ enableControl: true }), ['pause']);
    assert.deepEqual(of({ enableLockControl: true }), ['lock']);
    assert.deepEqual(of({ enableScheduleControl: true }), ['chargeNow']);
    assert.deepEqual(of({ enableControl: true, enableLockControl: true, enableScheduleControl: true }), ['pause', 'lock', 'chargeNow']);
  });

  for (const option of ['enableLockControl', 'enableScheduleControl']) {
    it(`${option} alone: write-capable client, no pause outlet, never a write without a command`, async () => {
      const { charger, created, clock, launch, outlet, at } = setup(undefined, [], { [option]: true });
      await launch();
      await clock.advance(600_000);
      assert.deepEqual(created, [{ host: '192.0.2.10', allowWrites: true }]);
      assert.equal(outlet(), undefined);
      assert.deepEqual(charger.sent, []);
      assert.ok(at('info').some((line) => line.includes(`${option === 'enableLockControl' ? 'lock' : 'Charge now'} control enabled for 1`)));
    });
  }
});

describe('V2CTrydanPlatform with enableControl on', () => {
  it('write-capable client, outlet exposed, but polling, startup and restore never write', async () => {
    const cached = new FakePlatformAccessory('Garage', hap.uuid.generate(uuidSeed('DEVICE_1')));
    cached.context = { host: '192.0.2.10', name: 'Garage' };
    const { charger, created, clock, launch, outlet, at } = setup(true, [cached]);
    await launch();
    await clock.advance(600_000);
    assert.deepEqual(created, [{ host: '192.0.2.10', allowWrites: true }]);
    assert.ok(outlet());
    assert.ok(at('info').includes('Garage: control enabled ("Charging allowed": pause and resume only)'));
    assert.deepEqual(charger.writes, [], 'no write without a HomeKit command');
    assert.ok(charger.reads > 50);
  });

  it('HomeKit turns the outlet off: one write, confirmed by read-back, outlet stays off', async () => {
    const { charger, clock, launch, outlet, at } = setup(true);
    await launch();
    const service = outlet();
    assert.ok(service);
    assert.equal(await readCharacteristic(service, C.On), true);
    charger.applyAfterReads = 1; // applied after one read
    await writeCharacteristic(service, C.On, false);
    assert.deepEqual(charger.writes, [true]);
    await clock.advance(2000);
    assert.equal(charger.paused, 1);
    assert.equal(await readCharacteristic(service, C.On), false);
    assert.ok(at('info').includes('Garage: pause confirmed'));
    await clock.advance(60_000);
    assert.deepEqual(charger.writes, [true]);
    assert.equal(await readCharacteristic(service, C.On), false);
  });

  it('not applied by the charger: outlet back to the real value, no retry', async () => {
    const { charger, clock, launch, outlet, at } = setup(true);
    await launch();
    const service = outlet();
    assert.ok(service);
    charger.ignoreWrites = true;
    await writeCharacteristic(service, C.On, false);
    await clock.advance(6000);
    assert.equal(await readCharacteristic(service, C.On), true, 'real value: not paused');
    assert.ok(at('warn').some((line) => line.startsWith('Garage: pause not confirmed after 4 read(s)')));
    await clock.advance(600_000);
    assert.deepEqual(charger.writes, [true]);
  });

  it('reads failing for 60 s: the reading is fresh, the command is written (ADR 0005)', async () => {
    const { charger, clock, launch, outlet, at } = setup(true);
    await launch();
    const service = outlet();
    assert.ok(service);
    charger.offline = true;
    await clock.advance(60_000);
    await writeCharacteristic(service, C.On, false);
    assert.deepEqual(charger.writes, [true]);
    assert.ok(at('info').includes('Garage: pause requested by HomeKit'));
  });

  it('refused when the charger is offline (no reading for more than 90 s): No Response, nothing sent', async () => {
    const { charger, clock, launch, outlet, at } = setup(true);
    await launch();
    const service = outlet();
    assert.ok(service);
    charger.offline = true;
    await clock.advance(91_000);
    await assert.rejects(writeCharacteristic(service, C.On, false), (error) => error === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    assert.deepEqual(charger.writes, []);
    assert.ok(at('warn').includes('Garage: pause requested by HomeKit refused (charger offline)'));
  });

  it('logs never contain the charger ID; the host only at debug level', async () => {
    const { charger, clock, launch, outlet, entries } = setup(true);
    await launch();
    const service = outlet();
    assert.ok(service);
    await writeCharacteristic(service, C.On, false);
    await clock.advance(10_000);
    assert.equal(charger.writes.length, 1);
    assert.ok(entries.some((entry) => entry.message.includes('write answered HTTP 200')), 'write summary at debug');
    for (const entry of entries) {
      assert.ok(!entry.message.includes(charger.id), entry.message);
      if (entry.level !== 'debug') {
        assert.ok(!entry.message.includes('192.0.2.10'), entry.message);
      }
    }
  });
});

describe('V2CTrydanPlatform: charging sensor around a pause (real test)', () => {
  it('pause confirmed -> "Recharge en cours" and OutletInUse off; resume -> on only when power is back', async () => {
    const { fake, charger, clock, launch, outlet } = setup(true);
    charger.chargeState = 2;
    charger.chargePowerW = 6945.3;
    await launch();
    const service = outlet();
    const sensor = fake.registered[0]?.getServiceById(S.OccupancySensor, 'charging');
    assert.ok(service && sensor);
    assert.equal(await readCharacteristic(sensor, C.OccupancyDetected), 1);
    assert.equal(await readCharacteristic(service, C.OutletInUse), true);

    await writeCharacteristic(service, C.On, false);
    await clock.advance(0);
    assert.deepEqual(charger.writes, [true]);
    assert.equal(await readCharacteristic(sensor, C.OccupancyDetected), 0, 'paused in state C: not charging');
    assert.equal(await readCharacteristic(service, C.OutletInUse), false);

    charger.chargePowerW = 0; // the vehicle ramps up again after the resume
    await clock.advance(5000);
    await writeCharacteristic(service, C.On, true);
    await clock.advance(0);
    assert.deepEqual(charger.writes, [true, false]);
    assert.equal(await readCharacteristic(service, C.On), true);
    assert.equal(await readCharacteristic(sensor, C.OccupancyDetected), 0, 'resumed but still 0 W');

    charger.chargePowerW = 6958.43;
    await clock.advance(10_000);
    assert.equal(await readCharacteristic(sensor, C.OccupancyDetected), 1, 'power back: charging');
    assert.equal(await readCharacteristic(service, C.OutletInUse), true);
  });
});

describe('V2CTrydanPlatform: origin of pause/resume transitions', () => {
  it('resumed from the V2C app (no HomeKit command) -> "charge resumed (not requested by HomeKit or Matter)", no write', async () => {
    const { charger, clock, launch, at } = setup(true);
    charger.chargeState = 2;
    charger.paused = 1; // stopped with the physical button
    await launch();
    charger.paused = 0; // resumed from the V2C app
    charger.chargePowerW = 6922.15;
    await clock.advance(10_000);
    assert.ok(at('info').includes('Garage: charge resumed (not requested by HomeKit or Matter)'));
    assert.ok(!at('info').some((line) => line.includes('requested by HomeKit') && !line.includes('not requested')));
    assert.deepEqual(charger.writes, []);
  });

  it('pause from the Home app -> requested, transition labelled as the confirmed command, confirmed', async () => {
    const { charger, clock, launch, outlet, at } = setup(true);
    charger.chargeState = 2;
    charger.chargePowerW = 6922.15;
    await launch();
    const service = outlet();
    assert.ok(service);
    await writeCharacteristic(service, C.On, false);
    await writeCharacteristic(service, C.On, false); // duplicates from the Home app
    await writeCharacteristic(service, C.On, false);
    await clock.advance(0);
    assert.deepEqual(charger.writes, [true]);
    assert.deepEqual(at('info').filter((line) => line.startsWith('Garage: pause') || line.includes('charge paused')), [
      'Garage: pause requested by HomeKit',
      'Garage: charge paused (confirmed HomeKit command)',
      'Garage: pause confirmed',
    ]);
    assert.deepEqual(at('warn'), []);
  });
});


describe('V2CTrydanPlatform with showSchedule', () => {
  function withSchedule(showSchedule: boolean, cache: FakePlatformAccessory[] = [], language?: string) {
    const fake = createApi();
    const { log, at } = createLog();
    const clock = new FakeClock();
    const charger = new FakeCharger();
    const config: PlatformConfig = {
      platform: PLATFORM_NAME, name: 'V2C Trydan', chargers: [{ name: 'Garage', host: '192.0.2.10', showSchedule }], pollIntervalSeconds: 10,
      ...(language === undefined ? {} : { language }),
    };
    const platform = new V2CTrydanPlatform(log, config, fake.api, { createClient: () => charger, scheduler: clock, now: () => clock.now });
    for (const accessory of cache) {
      platform.configureAccessory(asPlatformAccessory(accessory));
    }
    const launch = async () => {
      fake.emit('didFinishLaunching');
      await clock.advance(0);
    };
    return { fake, at, clock, charger, launch };
  }

  it('on: "Charging scheduled" created in the language, follows Timer, never writes', async () => {
    const { fake, clock, charger, launch, at } = withSchedule(true, [], 'fr');
    charger.patch = { Timer: 1 };
    await launch();
    const schedule = fake.registered[0]?.getServiceById(S.OccupancySensor, SCHEDULE_SUBTYPE);
    assert.ok(schedule);
    assert.equal(schedule.getCharacteristic(C.Name).value, 'Recharge programmée');
    assert.equal(await readCharacteristic(schedule, C.OccupancyDetected), 1);
    charger.patch = { Timer: 0 };
    await clock.advance(10_000);
    assert.equal(await readCharacteristic(schedule, C.OccupancyDetected), 0);
    assert.ok(at('info').includes('Garage: charging schedule disabled (Timer)'));
    assert.deepEqual(charger.writes, []);
  });

  it('turned off: the cached sensor is removed, not the accessory', async () => {
    const cached = new FakePlatformAccessory('Garage', hap.uuid.generate(uuidSeed('DEVICE_1')));
    cached.context = { host: '192.0.2.10', name: 'Garage' };
    cached.addService(S.OccupancySensor, 'Recharge programmée', SCHEDULE_SUBTYPE);
    const { fake, at, launch } = withSchedule(false, [cached]);
    await launch();
    assert.equal(cached.getServiceById(S.OccupancySensor, SCHEDULE_SUBTYPE), undefined);
    assert.ok(at('info').includes('Garage: "Recharge programmée" removed (showSchedule is off)'));
    assert.deepEqual(fake.unregistered, []);
    assert.ok(fake.updated.includes(cached));
  });
});

describe('V2CTrydanPlatform: "Charger lock" and "Charge now" over HAP (ADR 0004)', () => {
  const tiles = (fake: ReturnType<typeof createApi>) => ({
    lock: fake.registered[0]?.getServiceById(S.LockMechanism, LOCK_SUBTYPE),
    chargeNow: fake.registered[0]?.getServiceById(S.Switch, CHARGE_NOW_SUBTYPE),
    charging: fake.registered[0]?.getServiceById(S.OccupancySensor, CHARGING_SUBTYPE),
  });

  it('lock: SECURED -> one Locked=1 write, confirmed, SECURED shown, no fault on the sensors, info lines', async () => {
    const { fake, charger, clock, launch, at } = setup(undefined, [], { enableLockControl: true });
    await launch();
    const { lock, charging } = tiles(fake);
    assert.ok(lock && charging);
    assert.equal(await readCharacteristic(lock, C.LockCurrentState), C.LockCurrentState.UNSECURED);
    await writeCharacteristic(lock, C.LockTargetState, C.LockTargetState.SECURED);
    await clock.advance(2000);
    assert.deepEqual(charger.sent, ['Locked=1']);
    assert.equal(await readCharacteristic(lock, C.LockCurrentState), C.LockCurrentState.SECURED);
    assert.equal(await readCharacteristic(charging, C.StatusFault), 0, 'a voluntary lock is no fault');
    assert.ok(at('info').includes('Garage: lock requested by HomeKit'));
    assert.ok(at('info').includes('Garage: lock confirmed'));
    await clock.advance(10_000);
    assert.ok(at('info').includes('Garage: charger locked (Locked)'));
    assert.ok(!at('warn').some((line) => line.includes('Locked')));
    await clock.advance(600_000);
    assert.deepEqual(charger.sent, ['Locked=1'], 'never retried, never written by polling');
  });

  it('without enableLockControl: a lock made elsewhere still shows the fault and the warning (0.6.0)', async () => {
    const { fake, charger, clock, launch, at } = setup(true);
    charger.locked = 1;
    await launch();
    await clock.advance(10_000);
    const { lock, charging } = tiles(fake);
    assert.equal(lock, undefined);
    assert.ok(charging);
    assert.equal(await readCharacteristic(charging, C.StatusFault), 1);
    assert.ok(at('warn').includes('Garage: charger disabled (Locked); pause and resume commands are refused'));
  });

  it('Charge now: on -> one Timer=0 write; a change made elsewhere is followed without any write', async () => {
    const { fake, charger, clock, launch } = setup(undefined, [], { enableScheduleControl: true });
    await launch();
    const { chargeNow } = tiles(fake);
    assert.ok(chargeNow);
    assert.equal(await readCharacteristic(chargeNow, C.On), false, 'Timer 1: waiting for the schedule');
    await writeCharacteristic(chargeNow, C.On, true);
    await clock.advance(2000);
    assert.deepEqual(charger.sent, ['Timer=0']);
    assert.equal(await readCharacteristic(chargeNow, C.On), true);
    // The V2C app stops a forced charge: Timer 1 and Paused 1 (observed 2026-11-29)
    charger.timer = 1;
    charger.paused = 1;
    await clock.advance(10_000);
    assert.equal(await readCharacteristic(chargeNow, C.On), false);
    assert.equal(chargeNow.getCharacteristic(C.On).value, false, 'pushed to HomeKit');
    // A forced charge from the V2C app sets Timer 0
    charger.timer = 0;
    await clock.advance(10_000);
    assert.equal(chargeNow.getCharacteristic(C.On).value, true);
    assert.deepEqual(charger.sent, ['Timer=0'], 'no write for a change made elsewhere');
  });

  it('Charge now refused while the charger is locked (DISABLED): No Response, nothing sent', async () => {
    const { fake, charger, clock, launch, at } = setup(undefined, [], { enableScheduleControl: true, enableLockControl: true });
    charger.locked = 1;
    await launch();
    await clock.advance(10_000);
    const { chargeNow } = tiles(fake);
    assert.ok(chargeNow);
    await assert.rejects(writeCharacteristic(chargeNow, C.On, true));
    assert.deepEqual(charger.sent, []);
    assert.ok(at('warn').includes('Garage: Charge now on requested by HomeKit refused (charger disabled)'));
  });

  it('options turned off: the cached lock and switch are removed, not the accessory', async () => {
    const cached = new FakePlatformAccessory('Garage', hap.uuid.generate(uuidSeed('DEVICE_1')));
    cached.context = { host: '192.0.2.10', name: 'Garage' };
    cached.addService(S.LockMechanism, 'Charger lock', LOCK_SUBTYPE);
    cached.addService(S.Switch, 'Charge now', CHARGE_NOW_SUBTYPE);
    const { fake, at, launch, charger } = setup(undefined, [cached]);
    await launch();
    assert.equal(cached.getServiceById(S.LockMechanism, LOCK_SUBTYPE), undefined);
    assert.equal(cached.getServiceById(S.Switch, CHARGE_NOW_SUBTYPE), undefined);
    assert.ok(at('info').includes('Garage: "Charger lock" removed (enableLockControl is off)'));
    assert.ok(at('info').includes('Garage: "Charge now" removed (enableScheduleControl is off)'));
    assert.deepEqual(fake.unregistered, []);
    assert.ok(fake.updated.includes(cached));
    assert.deepEqual(charger.sent, []);
  });
});
