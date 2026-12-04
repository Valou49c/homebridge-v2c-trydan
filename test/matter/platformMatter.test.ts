// Matter accessories through the platform, with a fake api.matter and a fake charger (0.4.0): "Borne" (measuring
// outlet with enableControl, sensor otherwise), sensor "Maison" (enableHousePower), migration from 0.1.1, 0.2.0
// and 0.3.0.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';

import type { MatterAccessory, PlatformConfig } from 'homebridge';

import { CONTROL_SUBTYPE } from '../../src/homekit/chargerAccessory.js';
import { CHARGER_OUTLET_UUID_SUFFIX } from '../../src/matter/chargerOutlet.js';
import { CHARGE_NOW_UUID_SUFFIX, LOCK_UUID_SUFFIX } from '../../src/matter/commandTiles.js';
import { CHARGER_UUID_SUFFIX, HOUSE_UUID_SUFFIX } from '../../src/matter/energySensor.js';
import { V2CTrydanPlatform } from '../../src/platform.js';
import { PLATFORM_NAME } from '../../src/settings.js';
import { serialFromDeviceId, uuidSeed } from '../../src/v2c/identity.js';
import { createApi, createLog, hap, readCharacteristic } from '../helpers/homebridge.js';
import { Busy, FakeMatter, Failure } from '../helpers/matter.js';
import { FakeCharger, FakeClock, flush } from '../helpers/scheduler.js';

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

type Saved = { chargers: Record<string, { chargeWh: number; houseWh?: number }> };

function readSaved(storagePath: string): Saved {
  return JSON.parse(readFileSync(join(storagePath, 'homebridge-v2c-trydan', 'energy.json'), 'utf8')) as Saved;
}

const uuidOf = (suffix: string) => hap.uuid.generate(uuidSeed('DEVICE_1') + suffix);
/** "Borne" with enableControl: measuring OnOffOutlet (0.4.0) */
const OUTLET_UUID = uuidOf(CHARGER_OUTLET_UUID_SUFFIX);
/** "Borne" without enableControl: ElectricalSensor (0.3.0 and 0.4.0) */
const SENSOR_UUID = uuidOf(CHARGER_UUID_SUFFIX);
const HOUSE_UUID = uuidOf(HOUSE_UUID_SUFFIX);
/** 0.3.0: "Voiture", OnOffOutlet without measurement */
const CONTROL_CAR_UUID = uuidOf(':control-car');
/** 0.1.0 to 0.2.0: "Voiture", OnOffOutlet with power and energy (production in 0.1.1) */
const LEGACY_CAR_UUID = uuidOf(':energy-charge');
/** 0.2.0: "Maison", always-on OnOffOutlet with power and energy */
const LEGACY_HOUSE_UUID = uuidOf(':energy-house');
const SERIAL = serialFromDeviceId('DEVICE_1');

interface SetupOptions {
  enableControl?: boolean;
  enableLockControl?: boolean;
  enableScheduleControl?: boolean;
  enableEnergy?: boolean;
  enableHousePower?: boolean;
  /** Default: a new FakeMatter. 'absent': Homebridge without Matter (no isMatterEnabled, no api.matter) */
  matter?: FakeMatter | 'absent';
  matterEnabled?: boolean;
  storagePath?: string;
  versionOk?: boolean;
  charger?: FakeCharger;
  /** Default 'fr': this suite reproduces the French names of the maintainer's installation and its migrations;
   * null: no language in the configuration */
  language?: string | null;
}

function setup(options: SetupOptions = {}) {
  const storagePath = options.storagePath ?? mkdtempSync(join(tmpdir(), 'v2c-matter-'));
  dirs.push(storagePath);
  const matter = options.matter === 'absent' ? undefined : options.matter ?? new FakeMatter();
  const fake = createApi(matter === undefined ? { storagePath } : { matter, matterEnabled: options.matterEnabled, storagePath, versionOk: options.versionOk });
  const { log, at } = createLog();
  const clock = new FakeClock();
  const charger = options.charger ?? new FakeCharger();
  const config: PlatformConfig = {
    platform: PLATFORM_NAME,
    name: 'V2C Trydan',
    chargers: [{
      name: 'Garage', host: '192.0.2.10', enableControl: options.enableControl ?? false, enableEnergy: options.enableEnergy ?? true,
      enableHousePower: options.enableHousePower ?? false,
      ...(options.enableLockControl === undefined ? {} : { enableLockControl: options.enableLockControl }),
      ...(options.enableScheduleControl === undefined ? {} : { enableScheduleControl: options.enableScheduleControl }),
    }],
    pollIntervalSeconds: 10,
    ...(options.language === null ? {} : { language: options.language ?? 'fr' }),
  };
  const platform = new V2CTrydanPlatform(log, config, fake.api, {
    createClient: () => charger, scheduler: clock, now: () => clock.now, storagePath, defer: (callback) => setImmediate(callback),
  });
  const launch = async () => {
    fake.emit('didFinishLaunching');
    await clock.advance(0);
  };
  return { fake, platform, at, clock, charger, matter, storagePath, launch };
}

function power(matter: FakeMatter, uuid: string): unknown {
  return matter.value(uuid, 'electricalPowerMeasurement', 'activePower');
}

function energyMwh(matter: FakeMatter, uuid: string): number | undefined {
  return (matter.value(uuid, 'electricalEnergyMeasurement', 'cumulativeEnergyImported') as { energy: number } | undefined)?.energy;
}

/** An accessory as 0.1.1 or 0.2.0 left it in Homebridge's Matter cache: a measuring OnOffOutlet. */
function legacyOutlet(matter: FakeMatter, uuid: string, displayName: string, energy: number): MatterAccessory {
  const clusters = {
    onOff: { onOff: true },
    electricalPowerMeasurement: { activePower: 0, voltage: null, activeCurrent: null },
    electricalEnergyMeasurement: { cumulativeEnergyImported: { energy } },
  };
  return matter.seedCache({
    UUID: uuid, displayName, deviceType: matter.deviceTypes.OnOffOutlet, serialNumber: `${SERIAL}-car`, manufacturer: 'V2C', model: 'Trydan',
    context: { serial: SERIAL }, clusters,
  } as never, clusters);
}

/** A 0.3.0 sensor ("Borne" or "Maison") as Homebridge's Matter cache holds it. */
function cachedSensor(matter: FakeMatter, uuid: string, displayName: string, energy: number): MatterAccessory {
  const clusters = {
    electricalPowerMeasurement: { activePower: 0, voltage: null, activeCurrent: null },
    electricalEnergyMeasurement: { cumulativeEnergyImported: { energy } },
  };
  return matter.seedCache({
    UUID: uuid, displayName, deviceType: matter.deviceTypes.ElectricalSensor, serialNumber: `${SERIAL}-x`, manufacturer: 'V2C', model: 'Trydan',
    context: { serial: SERIAL }, clusters,
  } as never, clusters);
}

/** The 0.3.0 outlet "Voiture" (no measurement) as Homebridge's Matter cache holds it. */
function cachedControlCar(matter: FakeMatter): MatterAccessory {
  const clusters = { onOff: { onOff: true } };
  return matter.seedCache({
    UUID: CONTROL_CAR_UUID, displayName: 'Voiture', deviceType: matter.deviceTypes.OnOffOutlet, serialNumber: `${SERIAL}-control`,
    manufacturer: 'V2C', model: 'Trydan', context: { serial: SERIAL }, clusters,
  } as never, clusters);
}

const sorted = (uuids: string[]) => [...uuids].sort();
const unregistered = (matter: FakeMatter) => sorted(matter.unregistered.map((accessory) => accessory.UUID));

/** Restarts with the same Homebridge cache and storage, other options. */
function restart(matter: FakeMatter, storagePath: string, uuids: string[], options: SetupOptions) {
  const cached = uuids.map((uuid) => matter.accessory(uuid));
  const next = setup({ ...options, matter, storagePath });
  for (const accessory of cached) {
    next.platform.configureMatterAccessory(accessory);
  }
  return next;
}

function writeEnergyFile(storagePath: string, totals: { chargeWh: number; houseWh?: number }): void {
  mkdirSync(join(storagePath, 'homebridge-v2c-trydan'), { recursive: true });
  writeFileSync(join(storagePath, 'homebridge-v2c-trydan', 'energy.json'), JSON.stringify({ version: 1, chargers: { [SERIAL]: totals } }));
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'v2c-matter-'));
  dirs.push(dir);
  return dir;
}

describe('Matter not available or not enabled', () => {
  for (const [label, options] of [
    ['Homebridge without Matter (no isMatterEnabled, no api.matter)', { matter: 'absent' }],
    ['Matter disabled on the bridge (isMatterEnabled false, api.matter undefined)', { matter: new FakeMatter(), matterEnabled: false }],
  ] as const) {
    it(`${label}: one info line, no Matter call, no error, HAP unchanged`, async () => {
      const { at, clock, launch, fake, matter } = setup({ ...options, enableControl: true, enableHousePower: true });
      await launch();
      await clock.advance(60_000);
      assert.deepEqual(at('info').filter((line) => line.includes('enableEnergy')), [
        'enableEnergy is set but Matter is not enabled on this bridge: the Matter energy accessories are not created '
          + '(enable Matter on the child bridge to use them)',
      ]);
      assert.deepEqual(at('warn'), []);
      assert.deepEqual(at('error'), []);
      assert.equal(fake.registered.length, 1, 'HAP accessory still created');
      if (matter !== undefined) {
        assert.deepEqual(matter.registered, []);
        assert.deepEqual(matter.updates, []);
      }
    });
  }

  it('Homebridge older than 2.5.0 with Matter enabled: one info line, no Matter call', async () => {
    const matter = new FakeMatter();
    const { at, launch } = setup({ matter, versionOk: false });
    await launch();
    await flush();
    assert.ok(at('info').includes('enableEnergy needs Homebridge 2.5.0 or later (Matter API): '
      + 'the Matter energy accessories are not created'));
    assert.deepEqual(matter.registered, []);
    assert.deepEqual(at('warn'), []);
  });

  it('enableEnergy off: no info line at all, no Matter accessory even with Matter enabled and enableControl', async () => {
    const { at, launch } = setup({ matter: 'absent', enableEnergy: false });
    await launch();
    assert.ok(!at('info').some((line) => line.includes('enableEnergy') || line.includes('Matter')));
    const enabled = setup({ enableEnergy: false, enableControl: true });
    await enabled.launch();
    await flush();
    assert.deepEqual(enabled.matter?.registered, []);
  });

  it('enableHousePower without enableEnergy: one info line, no Matter accessory', async () => {
    const { at, launch, matter } = setup({ enableEnergy: false, enableHousePower: true, enableControl: true });
    assert.ok(matter);
    await launch();
    await flush();
    assert.ok(at('info').includes('Garage: enableHousePower has no effect without enableEnergy'));
    assert.deepEqual(matter.registered, []);
    assert.deepEqual(at('warn'), []);
  });
});

describe('Matter accessories by option (0.4.0)', () => {
  for (const [label, options, expected] of [
    ['enableEnergy + enableControl: the outlet "Borne" only', { enableControl: true }, [OUTLET_UUID]],
    ['enableEnergy alone: the sensor "Borne" only', {}, [SENSOR_UUID]],
    ['enableEnergy + enableControl + enableHousePower: the outlet "Borne" and the sensor "Maison"', { enableControl: true, enableHousePower: true },
      [OUTLET_UUID, HOUSE_UUID]],
    ['enableEnergy + enableHousePower: the sensors "Borne" and "Maison"', { enableHousePower: true }, [SENSOR_UUID, HOUSE_UUID]],
  ] as const) {
    it(label, async () => {
      const { at, launch, matter } = setup(options);
      assert.ok(matter);
      await launch();
      await flush();
      assert.deepEqual(matter.registered.map((accessory) => accessory.UUID), expected);
      assert.ok(at('info').includes('Energy over Matter enabled for 1 charger(s) (charger: outlet with enableControl, sensor otherwise; '
        + 'house sensor with enableHousePower)'));
      assert.ok(at('info').includes('Garage: Matter accessory "Borne" created'));
      assert.equal(at('info').includes('Garage: Matter accessory "Maison" created'), expected.includes(HOUSE_UUID));
      assert.ok(!at('info').some((line) => line.includes('"Voiture"')), 'no "Voiture" any more');
      assert.deepEqual(matter.unregistered, []);
      assert.deepEqual(at('warn'), []);
    });
  }
});

describe('Matter outlet "Borne" (enableControl): measurement and command', () => {
  it('OnOffOutlet with onOff, power and energy clusters, hashed serial, OnOff handlers', async () => {
    const { launch, matter } = setup({ enableControl: true });
    assert.ok(matter);
    await launch();
    await flush();
    const outlet = matter.accessory(OUTLET_UUID);
    assert.equal(outlet.displayName, 'Borne');
    assert.deepEqual(outlet.deviceType, { name: 'OnOffOutlet' });
    assert.equal(outlet.serialNumber, `${SERIAL}-outlet`);
    assert.deepEqual(outlet.context, { serial: SERIAL });
    assert.ok(!JSON.stringify(outlet).includes('DEVICE_1'), 'never the raw charger ID');
    assert.deepEqual(Object.keys(outlet.clusters ?? {}), ['onOff', 'electricalPowerMeasurement', 'electricalEnergyMeasurement']);
    assert.deepEqual(Object.keys((outlet.handlers as Record<string, object> | undefined)?.onOff ?? {}), ['on', 'off', 'toggle']);
  });

  it('charging power, 0 W and off while paused (even with the stale pre-pause ChargePower), null when the cache is stale', async () => {
    const { clock, charger, launch, matter } = setup({ enableControl: true });
    assert.ok(matter);
    charger.chargeState = 2;
    charger.chargePowerW = 6945.3;
    await launch();
    await flush();
    assert.equal(power(matter, OUTLET_UUID), 6_945_300);
    assert.equal(matter.value(OUTLET_UUID, 'onOff', 'onOff'), true);
    charger.paused = 1;
    charger.patch = { ChargePower: 6945.3 }; // not refreshed yet right after the pause
    await clock.advance(10_000);
    assert.equal(power(matter, OUTLET_UUID), 0);
    assert.equal(matter.value(OUTLET_UUID, 'onOff', 'onOff'), false);
    charger.offline = true;
    await clock.advance(120_000);
    assert.equal(power(matter, OUTLET_UUID), null);
    charger.offline = false;
    charger.patch = {};
    await clock.advance(300_000);
    assert.equal(power(matter, OUTLET_UUID), 0);
  });

  it('charging energy on the outlet, pushed at most every 60 s, saved as chargeWh', async () => {
    const { fake, clock, charger, launch, matter, storagePath } = setup({ enableControl: true });
    assert.ok(matter);
    charger.chargeState = 2;
    charger.chargePowerW = 7200;
    await launch();
    await clock.advance(600_000); // 10 min at 7200 W: 1200 Wh
    const energy = energyMwh(matter, OUTLET_UUID) ?? 0;
    assert.ok(Math.abs(energy - 1_200_000) <= 120_000, `about 1.2 kWh pushed, got ${energy} mWh`);
    const pushes = matter.updatesOf(OUTLET_UUID, 'electricalEnergyMeasurement').length;
    assert.ok(pushes >= 9 && pushes <= 11, `one push per minute, got ${pushes}`);
    fake.emit('shutdown');
    assert.ok(Math.abs((readSaved(storagePath).chargers[SERIAL]?.chargeWh ?? 0) - 1200) < 0.01);
  });

  it('off goes through the command controller (one write, read-back), the HAP outlet follows', async () => {
    const { fake, charger, clock, launch, matter, at } = setup({ enableControl: true });
    assert.ok(matter);
    await launch();
    await flush();
    await matter.invoke(OUTLET_UUID, 'off');
    await matter.invoke(OUTLET_UUID, 'off'); // duplicates from the Home app are accepted without a second write
    await clock.advance(0);
    await flush();
    assert.deepEqual(charger.writes, [true]);
    assert.ok(at('info').includes('Garage: pause requested by Matter'));
    assert.ok(at('info').includes('Garage: charge paused (confirmed Matter command)'));
    assert.ok(at('info').includes('Garage: pause confirmed'));
    assert.equal(matter.value(OUTLET_UUID, 'onOff', 'onOff'), false);
    assert.equal(power(matter, OUTLET_UUID), 0);
    const outlet = fake.registered[0]?.getServiceById(hap.Service.Outlet, CONTROL_SUBTYPE);
    assert.ok(outlet);
    assert.equal(await readCharacteristic(outlet, hap.Characteristic.On), false);
    assert.ok(matter.updates.every((update) => !update.duringHandler), 'no state pushed from inside a handler');
    // Pushed once at registration; Homebridge then set it to false itself: no flicker back to true
    assert.deepEqual(matter.updatesOf(OUTLET_UUID, 'onOff'), [{ onOff: true }]);
    assert.ok(at('debug').some((line) => /^Garage: Matter set "Borne" off received at \d\d:\d\d:\d\d\.\d{3}: accepted in \d+ ms$/.test(line)));
  });

  it('refusals: opposite command within 5 s -> Busy; offline -> Failure; state unchanged, no extra write', async () => {
    const { charger, clock, launch, matter, at } = setup({ enableControl: true });
    assert.ok(matter);
    await launch();
    await flush();
    await matter.invoke(OUTLET_UUID, 'off');
    await clock.advance(0);
    await assert.rejects(matter.invoke(OUTLET_UUID, 'on'), Busy);
    assert.equal(matter.value(OUTLET_UUID, 'onOff', 'onOff'), false);
    assert.ok(at('warn').includes('Garage: resume requested by Matter refused (less than 5 s since the previous command)'));
    assert.ok(at('debug').some((line) => line.startsWith('Garage: Matter set "Borne" to on (cached: paused')));
    assert.ok(!at('info').concat(at('warn')).some((line) => line.includes('by HomeKit')), 'no Matter command logged as HomeKit');
    charger.offline = true;
    // Reads failing but the reading still fresh (90 s): the command would be accepted; beyond: refused
    await clock.advance(91_000);
    await assert.rejects(matter.invoke(OUTLET_UUID, 'on'), Failure);
    assert.ok(at('warn').includes('Garage: resume requested by Matter refused (charger offline)'));
    assert.deepEqual(charger.writes, [true]);
  });

  it('charger disabled (Locked 1): Matter on and off refused with Failure, nothing written; the outlet keeps measuring', async () => {
    const { charger, clock, launch, matter, at } = setup({ enableControl: true });
    assert.ok(matter);
    charger.chargeState = 2;
    charger.chargePowerW = 7200;
    charger.patch = { Locked: 1 };
    await launch();
    await flush();
    await assert.rejects(matter.invoke(OUTLET_UUID, 'off'), Failure);
    await assert.rejects(matter.invoke(OUTLET_UUID, 'on'), Failure);
    assert.deepEqual(charger.writes, []);
    assert.equal(matter.value(OUTLET_UUID, 'onOff', 'onOff'), true);
    assert.equal(power(matter, OUTLET_UUID), 7_200_000);
    assert.equal(matter.value(OUTLET_UUID, 'bridgedDeviceBasicInformation', 'reachable'), undefined, 'never set unreachable');
    assert.ok(at('warn').includes('Garage: pause requested by Matter refused (charger disabled)'));
    charger.patch = {};
    await clock.advance(10_000);
    await matter.invoke(OUTLET_UUID, 'off');
    assert.deepEqual(charger.writes, [true], 'enabled again: allowed');
  });

  it('toggle from charging pauses; from paused resumes', async () => {
    const { charger, clock, launch, matter } = setup({ enableControl: true });
    assert.ok(matter);
    await launch();
    await flush();
    await matter.invoke(OUTLET_UUID, 'toggle');
    await clock.advance(6000);
    await matter.invoke(OUTLET_UUID, 'toggle');
    await clock.advance(0);
    assert.deepEqual(charger.writes, [true, false]);
  });

  it('order of the handler and the background read-back: a not-confirmed pause ends with OnOff back on, never pushed during the handler', async () => {
    const { charger, clock, launch, matter } = setup({ enableControl: true });
    assert.ok(matter);
    await launch();
    await flush();
    charger.ignoreWrites = true; // the charger does not apply it
    await matter.invoke(OUTLET_UUID, 'off'); // Homebridge sets OnOff false after the handler
    assert.equal(matter.value(OUTLET_UUID, 'onOff', 'onOff'), false);
    await clock.advance(6000);
    await flush();
    assert.equal(matter.value(OUTLET_UUID, 'onOff', 'onOff'), true, 'real state shown after the verification');
    assert.ok(matter.updates.every((update) => !update.duringHandler));
    assert.deepEqual(charger.writes, [true]);
  });

  it('a HAP command updates the Matter OnOff after its confirmation', async () => {
    const { fake, clock, launch, matter } = setup({ enableControl: true });
    assert.ok(matter);
    await launch();
    await flush();
    const outlet = fake.registered[0]?.getServiceById(hap.Service.Outlet, CONTROL_SUBTYPE);
    assert.ok(outlet);
    await outlet.getCharacteristic(hap.Characteristic.On).handleSetRequest(false);
    await clock.advance(0);
    await flush();
    assert.equal(matter.value(OUTLET_UUID, 'onOff', 'onOff'), false);
  });

  it('a refusal handed to Homebridge (logged by it at error level) prints on one line, with its Matter status', async () => {
    const { clock, launch, matter } = setup({ enableControl: true });
    assert.ok(matter);
    await launch();
    await flush();
    await matter.invoke(OUTLET_UUID, 'off');
    await clock.advance(0);
    const errors: unknown[] = [];
    await matter.invoke(OUTLET_UUID, 'on').catch((error: unknown) => errors.push(error));
    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof Busy);
    const printed = inspect(errors[0]);
    assert.ok(!printed.includes('\n    at '), printed);
    assert.match(printed, /^\[?Busy: Command refused: RATE_LIMITED/);
  });
});

describe('Matter sensors ("Borne" without enableControl, "Maison")', () => {
  it('ElectricalSensor, hashed serial, power and energy clusters, no OnOff and no handler (no command reaches them)', async () => {
    const { at, charger, launch, matter } = setup({ enableHousePower: true });
    assert.ok(matter);
    await launch();
    await flush();
    for (const [uuid, name, serial] of [[SENSOR_UUID, 'Borne', `${SERIAL}-charger`], [HOUSE_UUID, 'Maison', `${SERIAL}-house`]] as const) {
      const sensor = matter.accessory(uuid);
      assert.equal(sensor.displayName, name);
      assert.deepEqual(sensor.deviceType, { name: 'ElectricalSensor' });
      assert.equal(sensor.serialNumber, serial);
      assert.deepEqual(sensor.context, { serial: SERIAL });
      assert.ok(!JSON.stringify(sensor).includes('DEVICE_1'), 'never the raw charger ID');
      assert.deepEqual(Object.keys(sensor.clusters ?? {}), ['electricalPowerMeasurement', 'electricalEnergyMeasurement']);
      assert.equal(sensor.handlers, undefined);
      for (const command of ['on', 'off', 'toggle'] as const) {
        await assert.rejects(matter.invoke(uuid, command), /No handler registered/);
      }
      assert.deepEqual(matter.updatesOf(uuid, 'onOff'), []);
    }
    assert.deepEqual(charger.writes, []);
    assert.ok(!at('info').some((line) => line.includes('requested by')), 'the command controller is never involved');
  });

  it('with enableControl, "Maison" is still a sensor without any command', async () => {
    const { launch, matter } = setup({ enableControl: true, enableHousePower: true });
    assert.ok(matter);
    await launch();
    await flush();
    assert.equal(matter.accessory(HOUSE_UUID).handlers, undefined);
    await assert.rejects(matter.invoke(HOUSE_UUID, 'off'), /No handler registered/);
  });

  it('sensor "Borne": charging power, 0 W while paused, null when the cache is stale', async () => {
    const { clock, charger, launch, matter } = setup();
    assert.ok(matter);
    charger.chargeState = 2;
    charger.chargePowerW = 7200;
    await launch();
    await flush();
    assert.equal(power(matter, SENSOR_UUID), 7_200_000);
    charger.paused = 1;
    await clock.advance(10_000);
    assert.equal(power(matter, SENSOR_UUID), 0);
    charger.offline = true;
    await clock.advance(120_000);
    assert.equal(power(matter, SENSOR_UUID), null);
  });
});

describe('Reachability', () => {
  for (const [label, options, all] of [
    ['outlet "Borne" and "Maison"', { enableControl: true, enableHousePower: true }, [[OUTLET_UUID, 'Borne'], [HOUSE_UUID, 'Maison']]],
    ['sensor "Borne"', {}, [[SENSOR_UUID, 'Borne']]],
  ] as const) {
    it(`${label}: unreachable and no measurement as soon as the reading is stale (90 s, as the tiles), back on return`, async () => {
      const { at, clock, charger, launch, matter } = setup(options);
      assert.ok(matter);
      charger.chargeState = 2;
      charger.chargePowerW = 7200;
      charger.houseBaseW = 600;
      await launch();
      await flush();
      for (const [uuid] of all) {
        assert.equal(matter.value(uuid, 'bridgedDeviceBasicInformation', 'reachable'), undefined, 'reachable as registered');
      }
      charger.offline = true;
      // Last reading at t=0; failed reads every 10 s (still fresh at exactly 90 s); the stale timer fires at 90 s + 1 ms
      await clock.advance(30_001);
      assert.equal(power(matter, all[0][0]), 7_200_000, 'beyond 3 intervals: still measured');
      await clock.advance(90_000 - 30_001);
      assert.equal(power(matter, all[0][0]), 7_200_000);
      assert.equal(matter.value(all[0][0], 'bridgedDeviceBasicInformation', 'reachable'), undefined, 'exactly 90 s: still reachable');
      await clock.advance(2);
      for (const [uuid, name] of all) {
        assert.equal(power(matter, uuid), null, `${name}: published at 90 s, not at the 100 s attempt`);
        assert.equal(matter.value(uuid, 'bridgedDeviceBasicInformation', 'reachable'), false, name);
        assert.ok(at('debug').includes(`Garage: Matter "${name}" unreachable (no fresh reading)`));
      }
      charger.offline = false;
      await clock.advance(40_000);
      for (const [uuid, name] of all) {
        assert.equal(matter.value(uuid, 'bridgedDeviceBasicInformation', 'reachable'), true, name);
        assert.ok(at('debug').includes(`Garage: Matter "${name}" reachable again`));
        assert.equal(matter.updatesOf(uuid, 'bridgedDeviceBasicInformation').length, 2, 'one push per transition');
      }
      assert.equal(power(matter, all[0][0]), 7_200_000);
    });
  }

  it('shutdown clears the stale timer: no timer left', async () => {
    const { fake, clock, launch } = setup({ enableControl: true, enableHousePower: true });
    await launch();
    await flush();
    fake.emit('shutdown');
    assert.equal(clock.pending, 0);
  });
});

describe('Charging energy', () => {
  it('energy integrated from the displayed power, pushed at most every 60 s on "Borne", saved when delivery stops', async () => {
    const { at, clock, charger, launch, matter, storagePath } = setup();
    assert.ok(matter);
    charger.chargeState = 2;
    charger.chargePowerW = 7200;
    charger.patch = { ChargeEnergy: 1.21 };
    await launch();
    await clock.advance(600_000); // 10 min at 7200 W: 1200 Wh
    const energy = energyMwh(matter, SENSOR_UUID) ?? 0;
    assert.ok(Math.abs(energy - 1_200_000) <= 120_000, `about 1.2 kWh pushed, got ${energy} mWh`);

    charger.paused = 1; // delivery stops: totals saved, the session (plugged in) goes on
    await clock.advance(10_000);
    assert.ok(!at('debug').some((line) => line.includes('charging session ended')));
    const saved = readSaved(storagePath);
    assert.deepEqual(Object.keys(saved.chargers), [SERIAL]);
    // 61 readings 10 s apart at 7200 W, each held until the next one, the last until the pause reading: 610 s
    assert.ok(Math.abs((saved.chargers[SERIAL]?.chargeWh ?? 0) - 1220) < 0.01);
    await clock.advance(600_000);
    assert.ok(Math.abs((energyMwh(matter, SENSOR_UUID) ?? 0) - 1_220_000) < 10, 'paused: no energy added');
  });

  it('a session runs from plug-in to unplug, pauses included (observed: 0.019 kWh after a resume)', async () => {
    const { at, clock, charger, launch } = setup();
    charger.chargeState = 0; // unplugged when the plugin starts
    await launch();
    charger.chargeState = 1; // plugged, not charging yet: the session starts here
    await clock.advance(10_000);
    charger.chargeState = 2;
    charger.chargePowerW = 3600; // 1 Wh per second
    charger.patch = { ChargeEnergy: 0.3 };
    await clock.advance(300_000); // about 300 Wh
    charger.paused = 1;
    await clock.advance(60_000);
    charger.paused = 0; // resume: same session
    charger.patch = { ChargeEnergy: 0.62 };
    await clock.advance(300_000); // about 300 Wh more
    charger.chargeState = 0; // unplugged: the charger resets ChargeEnergy
    charger.patch = { ChargeEnergy: 0 };
    await clock.advance(10_000);
    const ended = at('debug').filter((line) => line.includes('charging session ended'));
    assert.equal(ended.length, 1, 'one session, not one per charging segment');
    assert.match(ended[0] ?? '', /^Garage: charging session ended \(vehicle unplugged\): 0\.6\d\d kWh integrated, last ChargeEnergy 0\.62 kWh$/);
  });

  it('a session already in progress when the plugin starts is reported as partial', async () => {
    const { at, clock, charger, launch } = setup();
    charger.chargeState = 2;
    charger.chargePowerW = 3600;
    await launch();
    await clock.advance(60_000);
    charger.chargeState = 0;
    await clock.advance(10_000);
    const partial = /^Garage: charging session ended \(vehicle unplugged\): 0\.0\d\d kWh integrated since the plugin started, /;
    assert.ok(at('debug').some((line) => partial.test(line)));
  });

  it('no integration across an outage of more than 3 intervals', async () => {
    const { fake, clock, charger, launch, storagePath } = setup();
    charger.chargeState = 2;
    charger.chargePowerW = 3600; // 1 Wh per second
    await launch();
    await clock.advance(60_000); // 60 Wh
    charger.offline = true;
    await clock.advance(3_600_000); // one hour without readings: nothing
    charger.offline = false;
    await clock.advance(300_000); // back within 5 min, then at most 300 Wh more
    fake.emit('shutdown');
    const saved = readSaved(storagePath);
    const wh = saved.chargers[SERIAL]?.chargeWh ?? 0;
    assert.ok(wh >= 60 && wh <= 370, `outage not integrated, got ${wh} Wh`);
  });
});

describe('Restart and option changes', () => {
  it('restart: "Borne" starts from the saved total, or from Homebridge\'s cached value when larger; never goes back', async () => {
    const matter = new FakeMatter();
    const first = setup({ matter, enableControl: true, enableHousePower: true });
    first.charger.chargeState = 2;
    first.charger.chargePowerW = 3600;
    await first.launch();
    await first.clock.advance(600_000); // 600 Wh
    first.fake.emit('shutdown');
    const saved = readSaved(first.storagePath);
    assert.ok(Math.abs((saved.chargers[SERIAL]?.chargeWh ?? 0) - 600) < 0.01);

    // Same storage, Homebridge cache restored (larger value in the cache: the file is behind)
    const cached = [OUTLET_UUID, HOUSE_UUID].map((uuid) => matter.accessory(uuid));
    matter.state.set(OUTLET_UUID, { ...matter.state.get(OUTLET_UUID), electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 900_000 } } });
    const second = setup({ matter, storagePath: first.storagePath, enableControl: true, enableHousePower: true });
    for (const accessory of cached) {
      second.platform.configureMatterAccessory(accessory);
    }
    await second.launch();
    await flush();
    assert.equal(matter.registered.length, 4, 're-registered on every start');
    assert.equal(energyMwh(matter, OUTLET_UUID), 900_000);
    for (const name of ['Borne', 'Maison']) {
      assert.ok(second.at('info').includes(`Garage: Matter accessory "${name}" restored from cache`), name);
    }
    assert.deepEqual(matter.unregistered, []);
  });

  it('enableEnergy turned off: the cached accessories are removed once every charger is identified', async () => {
    const matter = new FakeMatter();
    const first = setup({ matter, enableControl: true, enableHousePower: true });
    await first.launch();
    await flush();
    const second = restart(matter, first.storagePath, [OUTLET_UUID, HOUSE_UUID], { enableEnergy: false, enableControl: true, enableHousePower: true });
    await second.launch();
    await flush();
    assert.deepEqual(unregistered(matter), sorted([OUTLET_UUID, HOUSE_UUID]));
    assert.ok(second.at('info').includes('Matter accessory "Borne" removed: no current energy accessory matches it'));
  });

  for (const [label, from, to, oldUuid, newUuid, reason] of [
    ['enableControl turned off: the outlet "Borne" is replaced by the sensor', true, false, OUTLET_UUID, SENSOR_UUID,
      'replaced by the sensor "Borne", enableControl is off'],
    ['enableControl turned on: the sensor "Borne" is replaced by the outlet', false, true, SENSOR_UUID, OUTLET_UUID,
      'replaced by the outlet "Borne", enableControl is on'],
  ] as const) {
    it(`${label}, chargeWh carried over and never going back`, async () => {
      const matter = new FakeMatter();
      matter.slowReads = true;
      const first = setup({ matter, enableControl: from });
      await first.launch();
      await flush(20);
      first.fake.emit('shutdown');
      writeEnergyFile(first.storagePath, { chargeWh: 1000 });
      matter.state.set(oldUuid, { ...matter.state.get(oldUuid), electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 2_500_000 } } });
      const second = restart(matter, first.storagePath, [oldUuid], { enableControl: to });
      await second.launch();
      await flush(20);
      assert.deepEqual(unregistered(matter), [oldUuid]);
      assert.equal(matter.accessory(newUuid).displayName, 'Borne');
      assert.equal(energyMwh(matter, newUuid), 2_500_000, 'cache (2.5 kWh) larger than the file (1 kWh)');
      assert.equal(readSaved(first.storagePath).chargers[SERIAL]?.chargeWh, 2500, 'written at once');
      assert.ok(second.at('info').includes(`Garage: the Matter accessory "Borne" is removed (${reason}); `
        + 'its energy total (2.500 kWh) carries over to "Borne"'));
      assert.ok(second.at('info').includes(`Matter accessory "Borne" removed: ${reason}`));
      assert.ok(second.at('info').includes('Garage: Matter accessory "Borne" created'));
      assert.deepEqual(second.at('warn'), []);
    });
  }

  it('enableHousePower turned off: "Maison" removed, houseWh kept in the file (not fed, not erased); turned on again: resumes where it was', async () => {
    const matter = new FakeMatter();
    const first = setup({ matter, enableHousePower: true });
    first.charger.houseBaseW = 3600; // 1 Wh per second
    await first.launch();
    await first.clock.advance(300_000); // about 300 Wh
    first.fake.emit('shutdown');
    const houseWh = readSaved(first.storagePath).chargers[SERIAL]?.houseWh ?? 0;
    assert.ok(Math.abs(houseWh - 300) < 0.01);

    // Off: removed after its total is read; the house is no longer integrated
    matter.slowReads = true;
    const second = restart(matter, first.storagePath, [SENSOR_UUID, HOUSE_UUID], { enableHousePower: false });
    second.charger.houseBaseW = 3600;
    await second.launch();
    await flush(20);
    assert.deepEqual(unregistered(matter), [HOUSE_UUID]);
    assert.ok(second.at('info').includes('Garage: the Matter accessory "Maison" is removed (enableHousePower is off); '
      + 'its energy total (0.300 kWh) is kept for the house sensor (enableHousePower)'));
    assert.ok(second.at('info').includes('Matter accessory "Maison" removed: enableHousePower is off'));
    await second.clock.advance(600_000);
    second.fake.emit('shutdown');
    assert.equal(readSaved(first.storagePath).chargers[SERIAL]?.houseWh, houseWh, 'kept, not fed while off');

    // On again: a new "Maison" (Homebridge removed the old one), starting from the kept total
    matter.slowReads = false;
    const third = restart(matter, first.storagePath, [SENSOR_UUID], { enableHousePower: true });
    third.charger.houseBaseW = 3600;
    await third.launch();
    await flush();
    assert.ok(third.at('info').includes('Garage: Matter accessory "Maison" created'));
    assert.equal(energyMwh(matter, HOUSE_UUID), Math.round(houseWh * 1000), 'no reset to 0');
    await third.clock.advance(120_000);
    third.fake.emit('shutdown');
    const resumed = readSaved(first.storagePath).chargers[SERIAL]?.houseWh ?? 0;
    assert.ok(resumed > houseWh + 100 && resumed < houseWh + 130, `integrated again from ${houseWh} Wh, got ${resumed} Wh`);
  });

  it('enableHousePower off from the start: no "Maison", houseWh of an existing file kept as is', async () => {
    const storagePath = tempDir();
    writeEnergyFile(storagePath, { chargeWh: 100, houseWh: 777 });
    const { fake, clock, charger, launch, matter } = setup({ storagePath });
    assert.ok(matter);
    charger.houseBaseW = 3600;
    await launch();
    await clock.advance(120_000);
    fake.emit('shutdown');
    assert.deepEqual(matter.registered.map((accessory) => accessory.UUID), [SENSOR_UUID]);
    assert.equal(readSaved(storagePath).chargers[SERIAL]?.houseWh, 777);
  });
});

describe('Matter sensor "Maison" (enableHousePower)', () => {
  it('house power only (no voltage or current), fed by the same reading as "Borne"', async () => {
    const { launch, matter, charger } = setup({ enableHousePower: true });
    assert.ok(matter);
    charger.houseBaseW = 455;
    await launch();
    await flush();
    assert.equal(power(matter, HOUSE_UUID), 455_000);
    assert.equal(matter.value(HOUSE_UUID, 'electricalPowerMeasurement', 'voltage'), null);
    assert.equal(matter.value(HOUSE_UUID, 'electricalPowerMeasurement', 'activeCurrent'), null);
    assert.equal(charger.reads, 1, 'both accessories fed by the same reading');
  });

  it('subtract: outlet "Borne" + "Maison" = HousePower outside the smoothing window, through a pause and a resume', async () => {
    const { clock, charger, launch, matter } = setup({ enableControl: true, enableHousePower: true });
    assert.ok(matter);
    charger.chargeState = 2;
    charger.chargePowerW = 7200;
    charger.houseBaseW = 455;
    await launch();
    await flush();
    const checkSum = (label: string) => {
      const housePower = charger.reading().state.housePowerW ?? Number.NaN;
      const sum = Number(power(matter, OUTLET_UUID)) + Number(power(matter, HOUSE_UUID));
      assert.equal(sum, Math.round(housePower * 1000), label);
    };
    checkSum('charging');
    charger.paused = 1;
    await clock.advance(10_000);
    assert.equal(power(matter, HOUSE_UUID), 455_000, 'held during the window');
    await clock.advance(20_000);
    checkSum('paused');
    charger.houseBaseW = 2455; // kettle
    await clock.advance(10_000);
    checkSum('house change');
    charger.paused = 0;
    await clock.advance(30_000);
    checkSum('resumed');
  });

  it('clamp meter error (SlaveError not 0): "Maison" unreachable without any value, no house energy, "Borne" unchanged; back to 0: resumes', async () => {
    const { fake, clock, charger, launch, matter, storagePath, at } = setup({ enableHousePower: true });
    assert.ok(matter);
    charger.chargeState = 2;
    charger.chargePowerW = 7200;
    charger.houseBaseW = 3600; // 1 Wh per second
    await launch();
    await clock.advance(100_000); // 100 Wh
    assert.equal(power(matter, HOUSE_UUID), 3_600_000);
    const before = matter.updates.length;
    charger.patch = { SlaveError: 7 };
    await clock.advance(10_000);
    assert.equal(power(matter, HOUSE_UUID), null);
    assert.equal(matter.value(HOUSE_UUID, 'bridgedDeviceBasicInformation', 'reachable'), false);
    assert.ok(at('debug').includes('Garage: Matter "Maison" unreachable (clamp meter error)'));
    assert.ok(at('warn').includes('Garage: clamp meter error 07 (Slave not found); the house power is not shown'));
    // "Borne" keeps measuring and stays reachable
    assert.equal(power(matter, SENSOR_UUID), 7_200_000);
    assert.equal(matter.value(SENSOR_UUID, 'bridgedDeviceBasicInformation', 'reachable'), undefined);
    await clock.advance(600_000); // during the error: no house energy
    const housePowers = matter.updates.slice(before).filter((update) => update.uuid === HOUSE_UUID && update.cluster === 'electricalPowerMeasurement');
    assert.deepEqual(housePowers.map((update) => update.attributes.activePower), [null], 'one push of "no measurement", no value');
    // Back to 0: reachable again, a new reference (nothing for the interval before the first good reading)
    charger.patch = { SlaveError: 0 };
    await clock.advance(10_000);
    assert.equal(power(matter, HOUSE_UUID), 3_600_000);
    assert.equal(matter.value(HOUSE_UUID, 'bridgedDeviceBasicInformation', 'reachable'), true);
    assert.ok(at('info').includes('Garage: clamp meter back to normal (SlaveError 00)'));
    await clock.advance(100_000); // 100 Wh
    fake.emit('shutdown');
    // 100 Wh before the error + 100 Wh after it; the 610 s of the error (610 Wh) are not counted
    const houseWh = readSaved(storagePath).chargers[SERIAL]?.houseWh ?? 0;
    assert.ok(houseWh >= 195 && houseWh <= 212, `nothing integrated during the error, got ${houseWh} Wh`);
  });

  it('clamp meter error at the very first reading: "Maison" registered without a value and unreachable before any value is published', async () => {
    const { clock, charger, launch, matter } = setup({ enableHousePower: true });
    assert.ok(matter);
    charger.houseBaseW = 455;
    charger.patch = { SlaveError: 10 };
    await launch();
    await flush();
    const declared = matter.accessory(HOUSE_UUID).clusters as { electricalPowerMeasurement?: { activePower?: unknown } } | undefined;
    assert.equal(declared?.electricalPowerMeasurement?.activePower, null, 'declared without a value');
    const house = matter.updates.filter((update) => update.uuid === HOUSE_UUID);
    assert.deepEqual(house[0], { uuid: HOUSE_UUID, cluster: 'bridgedDeviceBasicInformation', attributes: { reachable: false }, duringHandler: false },
      'the first update is "unreachable"');
    assert.ok(house.filter((update) => update.cluster === 'electricalPowerMeasurement').every((update) => update.attributes.activePower === null));
    await clock.advance(30_000);
    assert.ok(matter.updates.filter((update) => update.uuid === HOUSE_UUID && update.cluster === 'electricalPowerMeasurement')
      .every((update) => update.attributes.activePower === null), 'still no value');
    charger.patch = {};
    await clock.advance(10_000);
    assert.equal(power(matter, HOUSE_UUID), 455_000);
    assert.equal(matter.value(HOUSE_UUID, 'bridgedDeviceBasicInformation', 'reachable'), true);
  });

  it('clamp meter error at the first reading, "Maison" restored from cache: no value pushed, unreachable first', async () => {
    const matter = new FakeMatter();
    const { charger, launch, platform } = setup({ matter, storagePath: tempDir(), enableHousePower: true });
    platform.configureMatterAccessory(cachedSensor(matter, SENSOR_UUID, 'Borne', 1_000_000));
    platform.configureMatterAccessory(cachedSensor(matter, HOUSE_UUID, 'Maison', 5_000_000));
    charger.patch = { SlaveError: 7 };
    await launch();
    await flush(20);
    const house = matter.updates.filter((update) => update.uuid === HOUSE_UUID);
    assert.equal(house[0]?.cluster, 'bridgedDeviceBasicInformation');
    assert.deepEqual(house[0]?.attributes, { reachable: false });
    assert.ok(house.filter((update) => update.cluster === 'electricalPowerMeasurement').every((update) => update.attributes.activePower === null));
    assert.ok((energyMwh(matter, HOUSE_UUID) ?? 0) >= 5_000_000, 'the cached total is kept');
  });

  it('SlaveError absent (older firmware): "Maison" unchanged', async () => {
    const { charger, launch, matter } = setup({ enableHousePower: true });
    assert.ok(matter);
    charger.houseBaseW = 455;
    charger.omit = ['SlaveError'];
    await launch();
    await flush();
    assert.equal(power(matter, HOUSE_UUID), 455_000);
  });

  it('house energy integrated from the smoothed power, saved as houseWh, no integration across an outage', async () => {
    const { fake, clock, charger, launch, matter, storagePath } = setup({ enableHousePower: true });
    assert.ok(matter);
    charger.chargeState = 2;
    charger.chargePowerW = 7200;
    charger.houseBaseW = 3600; // 1 Wh per second
    await launch();
    await clock.advance(600_000); // 600 Wh
    charger.offline = true;
    await clock.advance(3_600_000); // nothing
    charger.offline = false;
    await clock.advance(70_000);
    fake.emit('shutdown');
    const saved = readSaved(storagePath).chargers[SERIAL];
    const houseWh = saved?.houseWh ?? 0;
    assert.ok(houseWh >= 600 && houseWh <= 680, `outage not integrated, got ${houseWh} Wh`);
    assert.ok(Math.abs((saved?.chargeWh ?? 0) - 2 * houseWh) < 20, 'charging energy kept separately');
    assert.ok((energyMwh(matter, HOUSE_UUID) ?? 0) >= 600_000);
  });

  it('restart: houseWh from the file or Homebridge\'s cache, whichever is larger; a 0.1.1 file (no houseWh) starts at 0', async () => {
    const matter = new FakeMatter();
    const first = setup({ matter, enableHousePower: true });
    first.charger.houseBaseW = 3600;
    await first.launch();
    await first.clock.advance(300_000); // 300 Wh
    first.fake.emit('shutdown');
    const houseWh = readSaved(first.storagePath).chargers[SERIAL]?.houseWh ?? 0;
    assert.ok(Math.abs(houseWh - 300) < 0.01);

    matter.state.set(HOUSE_UUID, { ...matter.state.get(HOUSE_UUID), electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 500_000 } } });
    const second = restart(matter, first.storagePath, [HOUSE_UUID, SENSOR_UUID], { enableHousePower: true });
    await second.launch();
    await flush();
    assert.equal(energyMwh(matter, HOUSE_UUID), 500_000);
    assert.ok(second.at('info').includes('Garage: Matter accessory "Maison" restored from cache'));
    second.fake.emit('shutdown');
    assert.ok((readSaved(first.storagePath).chargers[SERIAL]?.houseWh ?? 0) >= 500, 'never goes back');

    // File written by 0.1.1: chargeWh only
    const old = tempDir();
    writeEnergyFile(old, { chargeWh: 1234 });
    const third = setup({ storagePath: old, enableHousePower: true });
    await third.launch();
    await flush();
    assert.ok(third.matter);
    assert.equal(energyMwh(third.matter, HOUSE_UUID), 0);
    assert.equal(energyMwh(third.matter, SENSOR_UUID), 1_234_000);
    assert.deepEqual(third.at('warn'), []);
  });
});

describe('Migration from 0.1.1 and 0.2.0 (totals read before removal)', () => {
  it('0.1.1 cache: the old "Voiture" total goes to the outlet "Borne" (larger of cache and file), then the old accessory is removed', async () => {
    const storagePath = tempDir();
    writeEnergyFile(storagePath, { chargeWh: 4000 });
    const matter = new FakeMatter();
    matter.slowReads = true; // a removal that did not wait for the read would lose the cached total
    const { at, fake, launch, platform } = setup({ matter, storagePath, enableControl: true });
    platform.configureMatterAccessory(legacyOutlet(matter, LEGACY_CAR_UUID, 'Voiture', 5_000_000));
    await launch();
    await flush(20);
    assert.equal(energyMwh(matter, OUTLET_UUID), 5_000_000, 'cache (5 kWh) larger than the file (4 kWh)');
    assert.deepEqual(unregistered(matter), [LEGACY_CAR_UUID]);
    assert.deepEqual(matter.registered.map((accessory) => accessory.UUID), [OUTLET_UUID]);
    assert.ok(at('info').includes('Garage: the Matter accessory "Voiture" is removed (replaced in 0.3.0); '
      + 'its energy total (5.000 kWh) carries over to "Borne"'));
    assert.ok(at('info').includes('Matter accessory "Voiture" removed: replaced in 0.3.0 (see the README, "Migration from 0.1, 0.2 or 0.3")'));
    assert.ok(at('info').includes('Garage: Matter accessory "Borne" created'), 'the outlet "Borne" is a new accessory');
    assert.deepEqual(at('warn'), []);
    assert.equal(readSaved(storagePath).chargers[SERIAL]?.chargeWh, 5000, 'written at once, before the removal');
    fake.emit('shutdown');
    assert.ok((readSaved(storagePath).chargers[SERIAL]?.chargeWh ?? 0) >= 5000, 'saved, never goes back');
  });

  it('0.1.1 cache behind the file: the file total is kept', async () => {
    const storagePath = tempDir();
    writeEnergyFile(storagePath, { chargeWh: 6000 });
    const matter = new FakeMatter();
    const { launch, platform } = setup({ matter, storagePath });
    platform.configureMatterAccessory(legacyOutlet(matter, LEGACY_CAR_UUID, 'Voiture', 5_000_000));
    await launch();
    await flush(20);
    assert.equal(energyMwh(matter, SENSOR_UUID), 6_000_000);
    assert.deepEqual(unregistered(matter), [LEGACY_CAR_UUID]);
  });

  for (const house of [true, false]) {
    it(`0.2.0 cache (outlets "Voiture" and "Maison"), enableHousePower ${house ? 'on' : 'off'}: both totals carried over, both removed`, async () => {
      const storagePath = tempDir();
      writeEnergyFile(storagePath, { chargeWh: 1000, houseWh: 1000 });
      const matter = new FakeMatter();
      matter.slowReads = true;
      const { at, fake, launch, platform } = setup({ matter, storagePath, enableControl: true, enableHousePower: house });
      platform.configureMatterAccessory(legacyOutlet(matter, LEGACY_CAR_UUID, 'Voiture', 2_000_000));
      platform.configureMatterAccessory(legacyOutlet(matter, LEGACY_HOUSE_UUID, 'Maison', 3_000_000));
      await launch();
      await flush(20);
      assert.equal(energyMwh(matter, OUTLET_UUID), 2_000_000);
      assert.deepEqual(unregistered(matter), sorted([LEGACY_CAR_UUID, LEGACY_HOUSE_UUID]));
      assert.equal(readSaved(storagePath).chargers[SERIAL]?.houseWh, 3000);
      if (house) {
        assert.equal(energyMwh(matter, HOUSE_UUID), 3_000_000);
        assert.ok(at('info').includes('Garage: the Matter accessory "Maison" is removed (replaced in 0.3.0); '
          + 'its energy total (3.000 kWh) carries over to "Maison"'));
      } else {
        assert.equal(matter.state.has(HOUSE_UUID), false, 'no "Maison"');
        assert.ok(at('info').includes('Garage: the Matter accessory "Maison" is removed (replaced in 0.3.0); its energy total (3.000 kWh) '
          + 'is kept for the house sensor (enableHousePower)'));
      }
      fake.emit('shutdown');
      assert.equal(readSaved(storagePath).chargers[SERIAL]?.houseWh, 3000, 'kept');
    });
  }

  it('0.1.1 cache with enableEnergy turned off: the old "Voiture" is simply removed', async () => {
    const matter = new FakeMatter();
    const { at, launch, platform } = setup({ matter, enableEnergy: false });
    platform.configureMatterAccessory(legacyOutlet(matter, LEGACY_CAR_UUID, 'Voiture', 5_000_000));
    await launch();
    await flush(20);
    assert.deepEqual(unregistered(matter), [LEGACY_CAR_UUID]);
    assert.ok(at('info').includes('Matter accessory "Voiture" removed: no current energy accessory matches it'));
    assert.deepEqual(matter.registered, []);
  });
});

describe('Migration from 0.3.0 (sensor "Borne", outlet "Voiture" without measurement, sensor "Maison")', () => {
  async function from030(enableHousePower: boolean) {
    const storagePath = tempDir();
    writeEnergyFile(storagePath, { chargeWh: 1000, houseWh: 2000 });
    const matter = new FakeMatter();
    matter.slowReads = true;
    const t = setup({ matter, storagePath, enableControl: true, enableHousePower });
    t.platform.configureMatterAccessory(cachedSensor(matter, SENSOR_UUID, 'Borne', 1_500_000));
    t.platform.configureMatterAccessory(cachedControlCar(matter));
    t.platform.configureMatterAccessory(cachedSensor(matter, HOUSE_UUID, 'Maison', 2_500_000));
    await t.launch();
    await flush(20);
    return t;
  }

  it('with enableHousePower: "Maison" kept as is (same UUID, restored from cache), "Borne" and "Voiture" replaced by the outlet', async () => {
    const { at, fake, matter, storagePath } = await from030(true);
    assert.ok(matter);
    assert.deepEqual(unregistered(matter), sorted([SENSOR_UUID, CONTROL_CAR_UUID]));
    assert.deepEqual(matter.registered.map((accessory) => accessory.UUID), [OUTLET_UUID, HOUSE_UUID]);
    assert.ok(at('info').includes('Garage: Matter accessory "Maison" restored from cache'));
    assert.ok(at('info').includes('Garage: Matter accessory "Borne" created'));
    assert.equal(energyMwh(matter, OUTLET_UUID), 1_500_000, 'chargeWh from the cached sensor (1.5 kWh > 1 kWh)');
    assert.equal(energyMwh(matter, HOUSE_UUID), 2_500_000);
    assert.ok(at('info').includes('Garage: the Matter accessory "Borne" is removed (replaced by the outlet "Borne", enableControl is on); '
      + 'its energy total (1.500 kWh) carries over to "Borne"'));
    assert.ok(at('info').includes('Matter accessory "Voiture" removed: replaced by the measuring charger outlet in 0.4.0 '
      + '(see the README, "Migration from 0.1, 0.2 or 0.3")'));
    assert.equal(readSaved(storagePath).chargers[SERIAL]?.chargeWh, 1500, 'written at once');
    assert.deepEqual(at('warn'), []);
    fake.emit('shutdown');
  });

  it('without enableHousePower: the three are removed, houseWh read from the cached "Maison" and kept', async () => {
    const { at, fake, matter, storagePath } = await from030(false);
    assert.ok(matter);
    assert.deepEqual(unregistered(matter), sorted([SENSOR_UUID, CONTROL_CAR_UUID, HOUSE_UUID]));
    assert.deepEqual(matter.registered.map((accessory) => accessory.UUID), [OUTLET_UUID]);
    assert.equal(energyMwh(matter, OUTLET_UUID), 1_500_000);
    assert.equal(readSaved(storagePath).chargers[SERIAL]?.houseWh, 2500, 'larger of cache and file, kept');
    assert.ok(at('info').includes('Matter accessory "Maison" removed: enableHousePower is off'));
    fake.emit('shutdown');
    assert.equal(readSaved(storagePath).chargers[SERIAL]?.houseWh, 2500);
  });

  it('0.3.0 without enableControl, enableHousePower on: nothing changes (both sensors restored from cache)', async () => {
    const storagePath = tempDir();
    const matter = new FakeMatter();
    const { at, launch, platform } = setup({ matter, storagePath, enableHousePower: true });
    platform.configureMatterAccessory(cachedSensor(matter, SENSOR_UUID, 'Borne', 1_000_000));
    platform.configureMatterAccessory(cachedSensor(matter, HOUSE_UUID, 'Maison', 2_000_000));
    await launch();
    await flush(20);
    assert.deepEqual(matter.unregistered, []);
    assert.ok(at('info').includes('Garage: Matter accessory "Borne" restored from cache'));
    assert.ok(at('info').includes('Garage: Matter accessory "Maison" restored from cache'));
    assert.equal(energyMwh(matter, SENSOR_UUID), 1_000_000);
  });
});

describe('Matter and energy code never touches the network', () => {
  it('src/matter and src/energy build no URL and make no request', () => {
    const root = new URL('../../../src/', import.meta.url);
    for (const folder of ['matter', 'energy']) {
      for (const file of readdirSync(new URL(`${folder}/`, root))) {
        const text = readFileSync(new URL(`${folder}/${file}`, root), 'utf8');
        for (const forbidden of ['fetch(', 'http:', '/write', '/read', 'LocalV2cClient', 'setPaused']) {
          assert.ok(!text.includes(forbidden), `${folder}/${file} contains ${forbidden}`);
        }
      }
    }
  });

  it('the sensors have no access to the command controller', () => {
    const text = readFileSync(new URL('../../../src/matter/energySensor.ts', import.meta.url), 'utf8');
    for (const forbidden of ['commandController', 'pauseController', 'requestOn', 'handlers']) {
      assert.ok(!text.includes(forbidden), `energySensor.ts contains ${forbidden}`);
    }
  });
});

describe('Names by language: created accessories only, UUIDs unchanged', () => {
  for (const [language, charger, house] of [[null, 'Charger', 'House'], ['en', 'Charger', 'House'], ['es', 'Cargador', 'Casa'],
    ['fr', 'Borne', 'Maison']] as const) {
    it(`language ${language ?? '(absent)'}: "${charger}" and "${house}" created, same UUIDs, commands logged with the name`, async () => {
      const { at, launch, matter } = setup({ enableControl: true, enableHousePower: true, language });
      assert.ok(matter);
      await launch();
      await flush();
      assert.deepEqual(matter.registered.map((accessory) => [accessory.UUID, accessory.displayName]), [[OUTLET_UUID, charger], [HOUSE_UUID, house]]);
      assert.ok(at('info').includes(`Garage: Matter accessory "${charger}" created`));
      await matter.invoke(OUTLET_UUID, 'off');
      await flush();
      assert.ok(at('debug').some((line) => line.startsWith(`Garage: Matter set "${charger}" off received at `)), 'trace');
      assert.ok(at('debug').some((line) => line.startsWith(`Garage: Matter set "${charger}" to off`)), 'controller');
    });
  }

  it('the sensors without enableControl: UUIDs independent of the language too', async () => {
    const seen: string[][] = [];
    for (const language of ['en', 'fr', 'es']) {
      const { launch, matter } = setup({ enableHousePower: true, language });
      assert.ok(matter);
      await launch();
      await flush();
      seen.push(matter.registered.map((accessory) => accessory.UUID));
    }
    assert.deepEqual(seen, [[SENSOR_UUID, HOUSE_UUID], [SENSOR_UUID, HOUSE_UUID], [SENSOR_UUID, HOUSE_UUID]]);
  });

  it('accessories created in French keep their names when the language changes (restored from cache), the new one takes it', async () => {
    const first = setup({ enableControl: true, enableHousePower: true, language: 'fr' });
    assert.ok(first.matter);
    await first.launch();
    await flush();
    // Restart in English, then in Spanish: the cached "Borne" and "Maison" are registered again under their names
    let matter = first.matter;
    for (const language of ['en', 'es']) {
      const next = restart(matter, first.storagePath, [OUTLET_UUID, HOUSE_UUID], { enableControl: true, enableHousePower: true, language });
      await next.launch();
      await flush();
      const registered = matter.registered.slice(-2).map((accessory) => [accessory.UUID, accessory.displayName]);
      assert.deepEqual(registered, [[OUTLET_UUID, 'Borne'], [HOUSE_UUID, 'Maison']], language);
      assert.ok(next.at('info').includes('Garage: Matter accessory "Borne" restored from cache'), language);
      assert.deepEqual(matter.unregistered, []);
      matter = next.matter ?? matter;
    }
    // enableControl turned off in English: the new sensor is "Charger", the cached outlet "Borne" is named as it is
    const off = restart(matter, first.storagePath, [OUTLET_UUID, HOUSE_UUID], { enableHousePower: true, language: 'en' });
    await off.launch();
    await flush();
    assert.deepEqual(matter.accessory(SENSOR_UUID).displayName, 'Charger');
    assert.equal(matter.accessory(HOUSE_UUID).displayName, 'Maison');
    assert.ok(off.at('info').some((line) => line.startsWith('Garage: the Matter accessory "Borne" is removed (replaced by the sensor "Charger", '
      + 'enableControl is off)')));
  });
});

describe('Matter: "Charger lock" (DoorLock) and "Charge now" (outlet), ADR 0004', () => {
  const LOCK_UUID = uuidOf(LOCK_UUID_SUFFIX);
  const NOW_UUID = uuidOf(CHARGE_NOW_UUID_SUFFIX);

  it('created only with energy over Matter and their option, in the language; no measurement cluster', async () => {
    const { matter, launch, at, clock } = setup({ enableLockControl: true, enableScheduleControl: true });
    assert.ok(matter);
    await launch();
    await clock.advance(0);
    const lock = matter.accessory(LOCK_UUID);
    const now = matter.accessory(NOW_UUID);
    assert.deepEqual([lock.displayName, now.displayName], ['Verrou de la borne', 'Charge immédiate']);
    assert.deepEqual(lock.deviceType, matter.deviceTypes.DoorLock);
    assert.deepEqual(now.deviceType, matter.deviceTypes.OnOffOutlet);
    assert.deepEqual(Object.keys(lock.clusters ?? {}), ['doorLock']);
    assert.deepEqual(Object.keys(now.clusters ?? {}), ['onOff']);
    assert.equal(lock.serialNumber, `${SERIAL}-lock`);
    assert.equal(matter.value(LOCK_UUID, 'doorLock', 'lockState'), 2, 'Locked 0: Unlocked');
    assert.equal(matter.value(NOW_UUID, 'onOff', 'onOff'), false, 'Timer 1: Charge now off');
    for (const uuid of [LOCK_UUID, NOW_UUID]) {
      assert.deepEqual(matter.updatesOf(uuid, 'electricalPowerMeasurement'), []);
      assert.deepEqual(matter.updatesOf(uuid, 'electricalEnergyMeasurement'), []);
      assert.deepEqual(matter.updatesOf(uuid, 'onOff').filter(() => uuid === LOCK_UUID), [], 'the lock never pushes OnOff');
    }
    assert.ok(at('info').includes('Garage: Matter accessory "Verrou de la borne" created'));
  });

  it('without enableEnergy: no Matter tile (HAP tiles only)', async () => {
    const { matter, launch } = setup({ enableEnergy: false, enableLockControl: true, enableScheduleControl: true });
    assert.ok(matter);
    await launch();
    assert.deepEqual(matter.registered, []);
  });

  it('lockDoor: one Locked=1 write, confirmed; the HAP lock follows; refused while busy (Busy)', async () => {
    const { matter, fake, launch, clock, charger, at } = setup({ enableLockControl: true, enableScheduleControl: true });
    assert.ok(matter);
    await launch();
    await clock.advance(0);
    charger.applyAfterReads = 2; // the read-back takes two more reads: the command stays in progress
    await matter.invokeLock(LOCK_UUID, 'lockDoor');
    await assert.rejects(matter.invoke(NOW_UUID, 'on'), (error: unknown) => error instanceof Busy);
    await clock.advance(4000);
    await flush();
    assert.deepEqual(charger.sent, ['Locked=1']);
    assert.ok(at('info').includes('Garage: lock requested by Matter'));
    assert.ok(at('info').includes('Garage: lock confirmed'));
    assert.equal(matter.value(LOCK_UUID, 'doorLock', 'lockState'), 1);
    const hapLock = fake.registered[0]?.getService(hap.Service.LockMechanism);
    assert.ok(hapLock);
    assert.equal(await readCharacteristic(hapLock, hap.Characteristic.LockCurrentState), hap.Characteristic.LockCurrentState.SECURED);
  });

  it('Charge now on: one Timer=0 write; refused (Failure) while locked; a change made elsewhere is followed', async () => {
    const { matter, launch, clock, charger } = setup({ enableLockControl: true, enableScheduleControl: true });
    assert.ok(matter);
    await launch();
    await clock.advance(0);
    await matter.invoke(NOW_UUID, 'on');
    await clock.advance(2000);
    await flush();
    assert.deepEqual(charger.sent, ['Timer=0']);
    charger.timer = 1;
    charger.locked = 1;
    await clock.advance(10_000);
    await flush();
    assert.equal(matter.value(NOW_UUID, 'onOff', 'onOff'), false, 'Timer 1 set elsewhere: off');
    assert.equal(matter.value(LOCK_UUID, 'doorLock', 'lockState'), 1, 'locked elsewhere: Locked');
    await assert.rejects(matter.invoke(NOW_UUID, 'on'), (error: unknown) => error instanceof Failure);
    assert.deepEqual(charger.sent, ['Timer=0']);
  });

  it('stale: both tiles unreachable', async () => {
    const { matter, launch, clock, charger } = setup({ enableLockControl: true, enableScheduleControl: true });
    assert.ok(matter);
    await launch();
    await clock.advance(0);
    charger.offline = true;
    await clock.advance(120_000);
    await flush();
    for (const uuid of [LOCK_UUID, NOW_UUID]) {
      assert.deepEqual(matter.updatesOf(uuid, 'bridgedDeviceBasicInformation').at(-1), { reachable: false });
    }
  });

  it('options turned off: the cached Matter tiles are removed', async () => {
    const first = setup({ enableLockControl: true, enableScheduleControl: true });
    assert.ok(first.matter);
    await first.launch();
    await first.clock.advance(0);
    const cachedLock = first.matter.accessory(LOCK_UUID);
    const cachedNow = first.matter.accessory(NOW_UUID);
    const second = setup({ matter: first.matter, storagePath: first.storagePath });
    second.platform.configureMatterAccessory(cachedLock);
    second.platform.configureMatterAccessory(cachedNow);
    await second.launch();
    await second.clock.advance(0);
    await flush();
    assert.deepEqual(first.matter.unregistered.map((accessory) => accessory.UUID).sort(), [LOCK_UUID, NOW_UUID].sort());
    assert.ok(second.at('info').includes('Matter accessory "Verrou de la borne" removed: enableLockControl is off'));
    assert.ok(second.at('info').includes('Matter accessory "Charge immédiate" removed: enableScheduleControl is off'));
  });
});
