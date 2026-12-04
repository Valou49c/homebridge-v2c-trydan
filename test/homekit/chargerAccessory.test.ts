import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CHARGE_NOW_SUBTYPE, CHARGING_SUBTYPE, CONTROL_SUBTYPE, ChargerAccessory, LOCK_SUBTYPE, PLUGGED_SUBTYPE, SCHEDULE_SUBTYPE,
} from '../../src/homekit/chargerAccessory.js';
import type { TileControl } from '../../src/homekit/chargerAccessory.js';
import { NAMES as LANGUAGE_NAMES } from '../../src/i18n.js';
import type { Names } from '../../src/i18n.js';
import { parseRealTimeData } from '../../src/v2c/parseRealTimeData.js';
import type { RealTimeReading } from '../../src/v2c/types.js';
import { LOCAL_RESPONSES, fixtureBody } from '../fixtures/v2c/responses.js';
import type { LocalResponseFixture } from '../fixtures/v2c/responses.js';
import { FakePlatformAccessory, asPlatformAccessory, hap, readCharacteristic, writeCharacteristic } from '../helpers/homebridge.js';

const C = hap.Characteristic;
const S = hap.Service;

function reading(fixture: LocalResponseFixture): RealTimeReading {
  return parseRealTimeData(JSON.parse(fixtureBody(fixture)));
}

function setup(fresh = true) {
  const platformAccessory = new FakePlatformAccessory('Garage', hap.uuid.generate('homebridge-v2c-trydan:DEVICE_1'));
  let isFresh = fresh;
  const handler = new ChargerAccessory({
    hap: hap as never,
    accessory: asPlatformAccessory(platformAccessory),
    serial: 'SERIAL_1',
    isFresh: () => isFresh,
  });
  const plugged = platformAccessory.getServiceById(S.OccupancySensor, PLUGGED_SUBTYPE);
  const charging = platformAccessory.getServiceById(S.OccupancySensor, CHARGING_SUBTYPE);
  assert.ok(plugged && charging);
  return { platformAccessory, handler, plugged, charging, setFresh: (value: boolean) => (isFresh = value) };
}

async function assertNoResponse(promise: Promise<unknown>): Promise<void> {
  // HAP turns the HapStatusError thrown by onGet into its numeric status, sent to HomeKit ("No Response")
  await assert.rejects(promise, (error: unknown) => {
    assert.equal(error, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    return true;
  });
}

describe('ChargerAccessory (real HAP services)', () => {
  it('sets AccessoryInformation and two named read-only occupancy sensors', () => {
    const { platformAccessory, plugged, charging } = setup();
    const info = platformAccessory.getService(S.AccessoryInformation);
    assert.ok(info);
    assert.equal(info.getCharacteristic(C.Manufacturer).value, 'V2C');
    assert.equal(info.getCharacteristic(C.Model).value, 'Trydan');
    assert.equal(info.getCharacteristic(C.SerialNumber).value, 'SERIAL_1');
    assert.equal(plugged.displayName, 'Vehicle plugged in', 'English by default');
    assert.equal(charging.displayName, 'Charging');
    const occupancySensors = platformAccessory.services.filter((service) => service.UUID === S.OccupancySensor.UUID);
    assert.equal(occupancySensors.length, 2);
    for (const service of occupancySensors) {
      for (const characteristic of service.characteristics) {
        assert.ok(!characteristic.props.perms.includes(hap.Perms.PAIRED_WRITE) || characteristic.UUID === C.Name.UUID
          || characteristic.UUID === C.ConfiguredName.UUID, `${characteristic.displayName} is writable`);
      }
    }
  });

  it('reuses existing services when restored from cache (no duplicates)', () => {
    const { platformAccessory } = setup();
    new ChargerAccessory({ hap: hap as never, accessory: asPlatformAccessory(platformAccessory), serial: 'SERIAL_1', isFresh: () => true });
    assert.equal(platformAccessory.services.filter((service) => service.UUID === S.OccupancySensor.UUID).length, 2);
  });

  it('onGet returns the cached values for the three real situations', async () => {
    const { handler, plugged, charging } = setup();
    const cases: [LocalResponseFixture, number, number][] = [
      [LOCAL_RESPONSES.realtimeDisconnected, 0, 0],
      [LOCAL_RESPONSES.realtimeConnected, 1, 0],
      [LOCAL_RESPONSES.realtimeCharging, 1, 1],
    ];
    for (const [fixture, pluggedValue, chargingValue] of cases) {
      handler.update(reading(fixture));
      assert.equal(await readCharacteristic(plugged, C.OccupancyDetected), pluggedValue);
      assert.equal(await readCharacteristic(charging, C.OccupancyDetected), chargingValue);
      assert.equal(await readCharacteristic(plugged, C.StatusFault), 0);
      assert.equal(await readCharacteristic(charging, C.StatusFault), 0);
    }
  });

  it('onGet raises SERVICE_COMMUNICATION_FAILURE before the first reading and when stale', async () => {
    const { handler, plugged, charging, setFresh } = setup();
    await assertNoResponse(readCharacteristic(plugged, C.OccupancyDetected));
    handler.update(reading(LOCAL_RESPONSES.realtimeCharging));
    assert.equal(await readCharacteristic(charging, C.OccupancyDetected), 1);
    setFresh(false);
    await assertNoResponse(readCharacteristic(charging, C.OccupancyDetected));
    await assertNoResponse(readCharacteristic(plugged, C.StatusFault));
  });

  it('pushes characteristics only when a value changes, and the firmware revision', () => {
    const { platformAccessory, handler, plugged, charging } = setup();
    const changes: string[] = [];
    for (const [label, service] of [['plugged', plugged], ['charging', charging]] as const) {
      for (const characteristic of [C.OccupancyDetected, C.StatusFault]) {
        service.getCharacteristic(characteristic).on('change', () => changes.push(`${label}.${characteristic === C.StatusFault ? 'fault' : 'occupancy'}`));
      }
    }
    handler.update(reading(LOCAL_RESPONSES.realtimeConnected));
    // First reading: initial sync of the four values
    assert.deepEqual(changes.sort(), ['charging.fault', 'charging.occupancy', 'plugged.fault', 'plugged.occupancy']);
    changes.length = 0;
    handler.update(reading(LOCAL_RESPONSES.realtimeConnected));
    assert.deepEqual(changes, [], 'no update when nothing changes');
    handler.update(reading(LOCAL_RESPONSES.realtimeCharging));
    assert.deepEqual(changes, ['charging.occupancy']);
    assert.equal(platformAccessory.getService(S.AccessoryInformation)?.getCharacteristic(C.FirmwareRevision).value, '2.5.1');
  });

  it('a fault sets StatusFault on both sensors and keeps "vehicle connected"', async () => {
    const { handler, plugged, charging } = setup();
    handler.update(reading(LOCAL_RESPONSES.realtimeCharging));
    const fault = reading(LOCAL_RESPONSES.realtimeCharging);
    fault.state.chargeState = 'Fault' as typeof fault.state.chargeState;
    handler.update(fault);
    assert.equal(await readCharacteristic(plugged, C.OccupancyDetected), 1);
    assert.equal(await readCharacteristic(charging, C.OccupancyDetected), 0);
    assert.equal(await readCharacteristic(plugged, C.StatusFault), 1);
    assert.equal(await readCharacteristic(charging, C.StatusFault), 1);
  });
});

describe('ChargerAccessory: disabled charger and ventilation required', () => {
  it('Locked 1: StatusFault on both sensors while disabled, cleared when enabled again', async () => {
    const { handler, plugged, charging } = setup();
    const disabled = reading(LOCAL_RESPONSES.realtimeConnected);
    disabled.state.disabled = true;
    handler.update(disabled);
    assert.equal(await readCharacteristic(plugged, C.StatusFault), 1);
    assert.equal(await readCharacteristic(charging, C.StatusFault), 1);
    assert.equal(await readCharacteristic(plugged, C.OccupancyDetected), 1, 'still plugged in');
    handler.update(reading(LOCAL_RESPONSES.realtimeConnected));
    assert.equal(await readCharacteristic(plugged, C.StatusFault), 0);
    assert.equal(await readCharacteristic(charging, C.StatusFault), 0);
  });

  it('ChargeState 6 (ventilation required): StatusFault on both sensors, "Vehicle plugged in" still detected', async () => {
    const { handler, plugged, charging } = setup();
    const ventilation = parseRealTimeData({ ...JSON.parse(fixtureBody(LOCAL_RESPONSES.realtimeConnected)) as object, ChargeState: 6 });
    handler.update(ventilation);
    assert.equal(await readCharacteristic(plugged, C.OccupancyDetected), 1);
    assert.equal(await readCharacteristic(charging, C.OccupancyDetected), 0);
    assert.equal(await readCharacteristic(plugged, C.StatusFault), 1);
    assert.equal(await readCharacteristic(charging, C.StatusFault), 1);
  });
});

describe('ChargerAccessory "Charging scheduled" (showSchedule)', () => {
  function build(accessory: FakePlatformAccessory, showSchedule: boolean, names?: Readonly<Names>) {
    return new ChargerAccessory({ hap: hap as never, accessory: asPlatformAccessory(accessory), serial: 'SERIAL_1', isFresh: () => true, showSchedule, names });
  }

  function withTimer(timer: unknown): RealTimeReading {
    return parseRealTimeData({ ...JSON.parse(fixtureBody(LOCAL_RESPONSES.realtimeDisconnected)) as object, Timer: timer });
  }

  it('absent by default; with showSchedule a read-only occupancy sensor that follows Timer, without StatusFault', async () => {
    const off = new FakePlatformAccessory('Garage', hap.uuid.generate('homebridge-v2c-trydan:DEVICE_1'));
    assert.equal(build(off, false).hasSchedule, false);
    assert.equal(off.getServiceById(S.OccupancySensor, SCHEDULE_SUBTYPE), undefined);

    const accessory = new FakePlatformAccessory('Garage', hap.uuid.generate('homebridge-v2c-trydan:DEVICE_1'));
    const handler = build(accessory, true);
    const schedule = accessory.getServiceById(S.OccupancySensor, SCHEDULE_SUBTYPE);
    assert.ok(schedule && handler.hasSchedule);
    assert.equal(schedule.displayName, 'Charging scheduled');
    assert.equal(schedule.testCharacteristic(C.StatusFault), false);
    for (const characteristic of schedule.characteristics) {
      assert.ok(!characteristic.props.perms.includes(hap.Perms.PAIRED_WRITE) || characteristic.UUID === C.Name.UUID
        || characteristic.UUID === C.ConfiguredName.UUID, `${characteristic.displayName} is writable`);
    }
    await assertNoResponse(readCharacteristic(schedule, C.OccupancyDetected));
    const changes: unknown[] = [];
    schedule.getCharacteristic(C.OccupancyDetected).on('change', (change: { newValue: unknown }) => changes.push(change.newValue));
    handler.update(withTimer(1));
    assert.equal(await readCharacteristic(schedule, C.OccupancyDetected), 1);
    handler.update(withTimer(1));
    handler.update(withTimer(0));
    assert.equal(await readCharacteristic(schedule, C.OccupancyDetected), 0);
    handler.update(withTimer(7));
    assert.equal(await readCharacteristic(schedule, C.OccupancyDetected), 0, 'unexpected value: last known value kept');
    assert.deepEqual(changes, [1, 0], 'pushed only on change');
  });

  it('stable subtype; reused from the cache; removed from the cache when the option is off again, other services kept', () => {
    assert.equal(SCHEDULE_SUBTYPE, 'schedule');
    const accessory = new FakePlatformAccessory('Garage', hap.uuid.generate('homebridge-v2c-trydan:DEVICE_1'));
    build(accessory, true);
    const restored = accessory.restoredFromCache();
    assert.equal(build(restored, true).removedSchedule, false);
    assert.equal(restored.services.filter((service) => service.UUID === S.OccupancySensor.UUID).length, 3, 'no duplicate');
    const again = restored.restoredFromCache();
    const handler = build(again, false);
    assert.equal(handler.removedSchedule, true);
    assert.equal(handler.scheduleName, 'Charging scheduled');
    assert.equal(again.getServiceById(S.OccupancySensor, SCHEDULE_SUBTYPE), undefined);
    assert.ok(again.getServiceById(S.OccupancySensor, PLUGGED_SUBTYPE) && again.getServiceById(S.OccupancySensor, CHARGING_SUBTYPE));
    assert.equal(build(again.restoredFromCache(), false).removedSchedule, false, 'nothing left to remove');
  });

  it('named in the language when created; a cached sensor keeps its name when the language changes', () => {
    for (const language of ['en', 'fr', 'es'] as const) {
      const accessory = new FakePlatformAccessory('Garage', hap.uuid.generate('homebridge-v2c-trydan:DEVICE_1'));
      build(accessory, true, LANGUAGE_NAMES[language]);
      const schedule = accessory.getServiceById(S.OccupancySensor, SCHEDULE_SUBTYPE);
      assert.equal(schedule?.getCharacteristic(C.Name).value, LANGUAGE_NAMES[language].schedule, language);
      assert.equal(schedule?.getCharacteristic(C.ConfiguredName).value, LANGUAGE_NAMES[language].schedule, language);
    }
    const accessory = new FakePlatformAccessory('Garage', hap.uuid.generate('homebridge-v2c-trydan:DEVICE_1'));
    build(accessory, true, LANGUAGE_NAMES.fr);
    const restored = accessory.restoredFromCache();
    const handler = build(restored, true, LANGUAGE_NAMES.es);
    const schedule = restored.getServiceById(S.OccupancySensor, SCHEDULE_SUBTYPE);
    assert.equal(schedule?.getCharacteristic(C.Name).value, 'Recharge programmée');
    assert.equal(schedule?.getCharacteristic(C.ConfiguredName).value, 'Recharge programmée');
    assert.equal(handler.scheduleName, 'Recharge programmée');
  });
});

describe('ChargerAccessory outlet "Charging allowed"', () => {
  function withControl(requestOn: (on: boolean) => Promise<void>, existing?: FakePlatformAccessory) {
    const platformAccessory = existing ?? new FakePlatformAccessory('Garage', hap.uuid.generate('homebridge-v2c-trydan:DEVICE_1'));
    const requests: boolean[] = [];
    const handler = new ChargerAccessory({
      hap: hap as never,
      accessory: asPlatformAccessory(platformAccessory),
      serial: 'SERIAL_1',
      isFresh: () => true,
      control: { requestOn: (on) => {
        requests.push(on);
        return requestOn(on);
      } },
    });
    const outlet = platformAccessory.getServiceById(S.Outlet, CONTROL_SUBTYPE);
    return { platformAccessory, handler, outlet, requests };
  }

  it('absent without control; the two sensors are unchanged', () => {
    const { platformAccessory, handler } = setup();
    assert.equal(platformAccessory.getServiceById(S.Outlet, CONTROL_SUBTYPE), undefined);
    assert.equal(handler.hasOutlet, false);
    assert.equal(handler.removedOutlet, false);
  });

  it('present with control: On = not paused, OutletInUse = Charging', async () => {
    const { handler, outlet } = withControl(async () => undefined);
    assert.ok(outlet);
    assert.equal(outlet.displayName, 'Charging allowed');
    await assert.rejects(readCharacteristic(outlet, C.On), (error) => error === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    handler.update(reading(LOCAL_RESPONSES.realtimeCharging));
    assert.equal(await readCharacteristic(outlet, C.On), true);
    assert.equal(await readCharacteristic(outlet, C.OutletInUse), true);
    handler.update(parseRealTimeData({ ...JSON.parse(fixtureBody(LOCAL_RESPONSES.realtimeConnected)), Paused: 1 }));
    assert.equal(await readCharacteristic(outlet, C.On), false);
    assert.equal(await readCharacteristic(outlet, C.OutletInUse), false);
    handler.update(parseRealTimeData({ ...JSON.parse(fixtureBody(LOCAL_RESPONSES.realtimeConnected)), Paused: 9 }));
    await assert.rejects(readCharacteristic(outlet, C.On), (error) => error === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  });

  it('onSet forwards a boolean to the controller; a refusal becomes "No Response"', async () => {
    const ok = withControl(async () => undefined);
    ok.handler.update(reading(LOCAL_RESPONSES.realtimeConnected));
    assert.ok(ok.outlet);
    await writeCharacteristic(ok.outlet, C.On, false);
    assert.deepEqual(ok.requests, [false]);
    const ko = withControl(async () => {
      throw new Error('refused');
    });
    ko.handler.update(reading(LOCAL_RESPONSES.realtimeConnected));
    assert.ok(ko.outlet);
    await assert.rejects(writeCharacteristic(ko.outlet, C.On, true), (error) => error === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  });

  it('while held, readings do not change On; on release the real value is shown', async () => {
    const { handler, outlet } = withControl(async () => undefined);
    assert.ok(outlet);
    const pushes: unknown[] = [];
    handler.update(reading(LOCAL_RESPONSES.realtimeConnected)); // Paused 0 -> On true
    // Spy on the plugin's own pushes (a HAP get also changes the value: not what is tested here)
    const original = outlet.updateCharacteristic.bind(outlet);
    outlet.updateCharacteristic = ((characteristic: Parameters<typeof original>[0], value: Parameters<typeof original>[1]) => {
      if (characteristic === C.On) {
        pushes.push(value);
      }
      return original(characteristic, value);
    }) as typeof outlet.updateCharacteristic;
    handler.holdOutletOn(false);
    handler.update(reading(LOCAL_RESPONSES.realtimeConnected)); // stale: still not paused
    assert.equal(await readCharacteristic(outlet, C.On), false, 'the requested value is shown');
    assert.deepEqual(pushes, []);
    handler.releaseOutletOn(true);
    assert.deepEqual(pushes, [true], 'not applied: back to the value really read');
  });

  it('removed from a cached accessory when control is off, sensors kept', () => {
    const cached = withControl(async () => undefined).platformAccessory;
    assert.ok(cached.getServiceById(S.Outlet, CONTROL_SUBTYPE));
    const handler = new ChargerAccessory({ hap: hap as never, accessory: asPlatformAccessory(cached), serial: 'SERIAL_1', isFresh: () => true });
    assert.equal(handler.removedOutlet, true);
    assert.equal(cached.getServiceById(S.Outlet, CONTROL_SUBTYPE), undefined);
    assert.ok(cached.getServiceById(S.OccupancySensor, PLUGGED_SUBTYPE));
    assert.ok(cached.getServiceById(S.OccupancySensor, CHARGING_SUBTYPE));
  });
});

describe('ChargerAccessory "Recharge en cours" and OutletInUse after a pause (real test)', () => {
  const base = JSON.parse(fixtureBody(LOCAL_RESPONSES.realtimeCharging)) as Record<string, unknown>;
  const at = (patch: Record<string, unknown>) => parseRealTimeData({ ...base, ...patch });

  it('state C paused at 0 W is not charging; resumed at 0 W neither; power back -> charging', async () => {
    const platformAccessory = new FakePlatformAccessory('Garage', hap.uuid.generate('homebridge-v2c-trydan:DEVICE_1'));
    const handler = new ChargerAccessory({
      hap: hap as never, accessory: asPlatformAccessory(platformAccessory), serial: 'SERIAL_1', isFresh: () => true,
      control: { requestOn: async () => undefined },
    });
    const charging = platformAccessory.getServiceById(S.OccupancySensor, CHARGING_SUBTYPE);
    const plugged = platformAccessory.getServiceById(S.OccupancySensor, PLUGGED_SUBTYPE);
    const outlet = platformAccessory.getServiceById(S.Outlet, CONTROL_SUBTYPE);
    assert.ok(charging && plugged && outlet);
    const check = async (label: string, chargingValue: number, inUse: boolean, on: boolean) => {
      assert.equal(await readCharacteristic(charging, C.OccupancyDetected), chargingValue, label);
      assert.equal(await readCharacteristic(outlet, C.OutletInUse), inUse, label);
      assert.equal(await readCharacteristic(outlet, C.On), on, label);
      assert.equal(await readCharacteristic(plugged, C.OccupancyDetected), 1, label);
    };

    handler.update(at({ ChargeState: 2, Paused: 0, ChargePower: 6945.3, Intensity: 32 }));
    await check('charging before the pause', 1, true, true);
    handler.update(at({ ChargeState: 2, Paused: 1, ChargePower: 6945.3, Intensity: 0 }));
    await check('immediately after the pause (power not refreshed)', 0, false, false);
    handler.update(at({ ChargeState: 2, Paused: 1, ChargePower: 0, Intensity: 0 }));
    await check('15 s after the pause', 0, false, false);
    handler.update(at({ ChargeState: 2, Paused: 0, ChargePower: 0, Intensity: 32 }));
    await check('immediately after the resume (0 W)', 0, false, true);
    handler.update(at({ ChargeState: 2, Paused: 0, ChargePower: 6958.43, Intensity: 32 }));
    await check('20 s after the resume', 1, true, true);
  });
});

describe('ChargerAccessory ConfiguredName', () => {
  function build(accessory: FakePlatformAccessory, names?: Readonly<Names>, control = true) {
    return new ChargerAccessory({
      hap: hap as never, accessory: asPlatformAccessory(accessory), serial: 'SERIAL_1', isFresh: () => true,
      control: control ? { requestOn: async () => undefined } : undefined, names,
    });
  }

  /** [service, Name, ConfiguredName] of the three services */
  function namesOf(accessory: FakePlatformAccessory): [unknown, unknown][] {
    return [accessory.getServiceById(S.OccupancySensor, PLUGGED_SUBTYPE), accessory.getServiceById(S.OccupancySensor, CHARGING_SUBTYPE),
      accessory.getServiceById(S.Outlet, CONTROL_SUBTYPE)].map((service) => {
      assert.ok(service);
      assert.equal(service.characteristics.filter((characteristic) => characteristic.UUID === C.ConfiguredName.UUID).length, 1);
      return [service.getCharacteristic(C.Name).value, service.getCharacteristic(C.ConfiguredName).value];
    });
  }

  it('new accessory: Name and ConfiguredName in the language (English by default), once', () => {
    for (const [names, expected] of [[undefined, LANGUAGE_NAMES.en], [LANGUAGE_NAMES.en, LANGUAGE_NAMES.en], [LANGUAGE_NAMES.fr, LANGUAGE_NAMES.fr],
      [LANGUAGE_NAMES.es, LANGUAGE_NAMES.es]] as const) {
      const accessory = new FakePlatformAccessory('Garage', hap.uuid.generate('homebridge-v2c-trydan:DEVICE_1'));
      build(accessory, names);
      build(accessory, names);
      assert.deepEqual(namesOf(accessory), [[expected.plugged, expected.plugged], [expected.charging, expected.charging],
        [expected.control, expected.control]]);
      assert.equal(accessory.displayName, 'Garage', 'the accessory keeps the name of the configuration');
    }
  });

  it('cached services keep their names when the language changes; a service added later takes the new language', () => {
    const accessory = new FakePlatformAccessory('Garage', hap.uuid.generate('homebridge-v2c-trydan:DEVICE_1'));
    build(accessory, LANGUAGE_NAMES.fr, false);
    const restored = accessory.restoredFromCache();
    const handler = build(restored, LANGUAGE_NAMES.en, true);
    const fr = LANGUAGE_NAMES.fr;
    const en = LANGUAGE_NAMES.en;
    assert.deepEqual(namesOf(restored), [[fr.plugged, fr.plugged], [fr.charging, fr.charging], [en.control, en.control]]);
    assert.equal(handler.outletName, en.control);
    const again = restored.restoredFromCache();
    assert.equal(build(again, LANGUAGE_NAMES.es).outletName, en.control, 'restored outlet: its name, for the logs too');
    assert.deepEqual(namesOf(again), [[fr.plugged, fr.plugged], [fr.charging, fr.charging], [en.control, en.control]]);
    assert.equal(build(again.restoredFromCache(), LANGUAGE_NAMES.es, false).outletName, en.control, 'removed outlet: its name');
  });

  it('a name chosen in the Home app survives the accessory cache and a restart', async () => {
    const accessory = new FakePlatformAccessory('Garage', hap.uuid.generate('homebridge-v2c-trydan:DEVICE_1'));
    build(accessory);
    const outlet = accessory.getServiceById(S.Outlet, CONTROL_SUBTYPE);
    assert.ok(outlet);
    // The Home app renames the service: a write of ConfiguredName by the controller
    await writeCharacteristic(outlet, C.ConfiguredName, 'Charge voiture');
    const restored = accessory.restoredFromCache();
    build(restored);
    assert.equal(restored.getServiceById(S.Outlet, CONTROL_SUBTYPE)?.getCharacteristic(C.ConfiguredName).value, 'Charge voiture');
    assert.equal(restored.getServiceById(S.OccupancySensor, PLUGGED_SUBTYPE)?.getCharacteristic(C.ConfiguredName).value, 'Vehicle plugged in');
  });

  it('an accessory cached by 0.0.1 (no ConfiguredName) gets it from its existing Name, whatever the language', () => {
    for (const names of [undefined, LANGUAGE_NAMES.es]) {
      const old = new FakePlatformAccessory('Garage', hap.uuid.generate('homebridge-v2c-trydan:DEVICE_1'));
      old.addService(S.Outlet, 'Recharge autorisée', CONTROL_SUBTYPE);
      const outlet = old.getServiceById(S.Outlet, CONTROL_SUBTYPE);
      assert.ok(outlet);
      assert.equal(outlet.testCharacteristic(C.ConfiguredName), false);
      build(old, names);
      assert.equal(outlet.getCharacteristic(C.ConfiguredName).value, 'Recharge autorisée');
      assert.equal(outlet.getCharacteristic(C.Name).value, 'Recharge autorisée');
    }
  });
});

describe('ChargerAccessory: "Charger lock" and "Charge now" (ADR 0004)', () => {
  function withTiles(options: { lock?: boolean; chargeNow?: boolean; refuse?: boolean; fresh?: boolean; existing?: FakePlatformAccessory } = {}) {
    const platformAccessory = options.existing ?? new FakePlatformAccessory('Garage', hap.uuid.generate('homebridge-v2c-trydan:DEVICE_1'));
    let isFresh = options.fresh ?? true;
    const calls: string[] = [];
    const control = (kind: string): TileControl => ({
      request: async (on, name) => {
        calls.push(`${kind} ${on} ${name}`);
        if (options.refuse === true) {
          throw new Error('refused');
        }
      },
    });
    const handler = new ChargerAccessory({
      hap: hap as never,
      accessory: asPlatformAccessory(platformAccessory),
      serial: 'SERIAL_1',
      isFresh: () => isFresh,
      ...(options.lock === true ? { lock: control('lock') } : {}),
      ...(options.chargeNow === true ? { chargeNow: control('chargeNow') } : {}),
    });
    const lock = platformAccessory.getServiceById(S.LockMechanism, LOCK_SUBTYPE);
    const chargeNow = platformAccessory.getServiceById(S.Switch, CHARGE_NOW_SUBTYPE);
    return { platformAccessory, handler, lock, chargeNow, calls, setFresh: (value: boolean) => (isFresh = value) };
  }
  const withFields = (fields: Record<string, unknown>) => parseRealTimeData({
    ...(JSON.parse(fixtureBody(LOCAL_RESPONSES.realtimeConnected)) as Record<string, unknown>), ...fields,
  });

  it('absent by default; created with their option, named in English by default', () => {
    const none = withTiles();
    assert.equal(none.lock, undefined);
    assert.equal(none.chargeNow, undefined);
    const both = withTiles({ lock: true, chargeNow: true });
    assert.ok(both.lock && both.chargeNow);
    assert.equal(both.lock.getCharacteristic(C.Name).value, 'Charger lock');
    assert.equal(both.chargeNow.getCharacteristic(C.Name).value, 'Charge now');
    assert.equal(both.handler.lockTile.removed, false);
  });

  it('lock: Locked 1 -> SECURED (current and target), 0 -> UNSECURED, unexpected value -> current UNKNOWN', async () => {
    const { handler, lock } = withTiles({ lock: true });
    assert.ok(lock);
    handler.update(withFields({ Locked: 1 }));
    assert.equal(await readCharacteristic(lock, C.LockCurrentState), C.LockCurrentState.SECURED);
    assert.equal(await readCharacteristic(lock, C.LockTargetState), C.LockTargetState.SECURED);
    handler.update(withFields({ Locked: 0 }));
    assert.equal(await readCharacteristic(lock, C.LockCurrentState), C.LockCurrentState.UNSECURED);
    assert.equal(lock.getCharacteristic(C.LockTargetState).value, C.LockTargetState.UNSECURED, 'pushed');
    handler.update(withFields({ Locked: 7 }));
    assert.equal(await readCharacteristic(lock, C.LockCurrentState), C.LockCurrentState.UNKNOWN);
    assert.equal(await readCharacteristic(lock, C.LockTargetState), C.LockTargetState.UNSECURED, 'last target kept');
  });

  it('no reading yet, or stale: "No Response" on both tiles', async () => {
    const { handler, lock, chargeNow, setFresh } = withTiles({ lock: true, chargeNow: true });
    assert.ok(lock && chargeNow);
    await assertNoResponse(readCharacteristic(lock, C.LockCurrentState));
    await assertNoResponse(readCharacteristic(chargeNow, C.On));
    handler.update(withFields({}));
    setFresh(false);
    await assertNoResponse(readCharacteristic(lock, C.LockCurrentState));
    await assertNoResponse(readCharacteristic(lock, C.LockTargetState));
    await assertNoResponse(readCharacteristic(chargeNow, C.On));
  });

  it('Charge now: On = Timer 0, follows a change made elsewhere (V2C app, button) without any write', async () => {
    const { handler, chargeNow, calls } = withTiles({ chargeNow: true });
    assert.ok(chargeNow);
    handler.update(withFields({ Timer: 1 }));
    assert.equal(await readCharacteristic(chargeNow, C.On), false);
    handler.update(withFields({ Timer: 0 }));
    assert.equal(chargeNow.getCharacteristic(C.On).value, true, 'pushed');
    handler.update(withFields({ Timer: 1, Paused: 1 }));
    assert.equal(chargeNow.getCharacteristic(C.On).value, false);
    assert.deepEqual(calls, []);
  });

  it('onSet goes to the control with the tile name; held value shown until released', async () => {
    const { handler, lock, chargeNow, calls } = withTiles({ lock: true, chargeNow: true });
    assert.ok(lock && chargeNow);
    handler.update(withFields({ Locked: 0, Timer: 1 }));
    await writeCharacteristic(lock, C.LockTargetState, C.LockTargetState.SECURED);
    await writeCharacteristic(chargeNow, C.On, true);
    assert.deepEqual(calls, ['lock true Charger lock', 'chargeNow true Charge now']);
    handler.lockDisplay.hold(true);
    handler.update(withFields({ Locked: 0, Timer: 1 }));
    assert.equal(await readCharacteristic(lock, C.LockTargetState), C.LockTargetState.SECURED, 'held');
    assert.equal(await readCharacteristic(lock, C.LockCurrentState), C.LockCurrentState.UNSECURED, 'current is the value read');
    handler.lockDisplay.release(true);
    assert.equal(await readCharacteristic(lock, C.LockTargetState), C.LockTargetState.UNSECURED, 'back to the value read');
  });

  it('a refused command: "No Response"', async () => {
    const { handler, lock, chargeNow } = withTiles({ lock: true, chargeNow: true, refuse: true });
    assert.ok(lock && chargeNow);
    handler.update(withFields({}));
    await assertNoResponse(writeCharacteristic(lock, C.LockTargetState, C.LockTargetState.SECURED));
    await assertNoResponse(writeCharacteristic(chargeNow, C.On, true));
  });

  it('Locked 1: fault on the sensors without enableLockControl, none with it', () => {
    const without = withTiles();
    without.handler.update(withFields({ Locked: 1 }));
    assert.equal(without.handler.values?.statusFault, 1);
    const withLock = withTiles({ lock: true });
    withLock.handler.update(withFields({ Locked: 1 }));
    assert.equal(withLock.handler.values?.statusFault, 0);
  });

  it('option turned off: the cached tile is removed, with its own name', () => {
    const cached = new FakePlatformAccessory('Garage', hap.uuid.generate('homebridge-v2c-trydan:DEVICE_1'));
    cached.addService(S.LockMechanism, 'Verrou de la borne', LOCK_SUBTYPE);
    cached.addService(S.Switch, 'Charge immédiate', CHARGE_NOW_SUBTYPE);
    const { handler, lock, chargeNow } = withTiles({ existing: cached });
    assert.equal(lock, undefined);
    assert.equal(chargeNow, undefined);
    assert.deepEqual([handler.lockTile.removed, handler.lockTile.name], [true, 'Verrou de la borne']);
    assert.deepEqual([handler.chargeNowTile.removed, handler.chargeNowTile.name], [true, 'Charge immédiate']);
  });
});
