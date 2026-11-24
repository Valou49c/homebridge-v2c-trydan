import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { PlatformConfig } from 'homebridge';

import { clockText, connectionTag, resultText, traced } from '../../src/control/commandTrace.js';
import { ControlRefusedError } from '../../src/control/pauseController.js';
import { CONTROL_SUBTYPE } from '../../src/homekit/chargerAccessory.js';
import { V2CTrydanPlatform } from '../../src/platform.js';
import { PLATFORM_NAME } from '../../src/settings.js';
import { createApi, createLog, hap } from '../helpers/homebridge.js';
import { FakeCharger, FakeClock } from '../helpers/scheduler.js';

describe('commandTrace', () => {
  it('connection tag: 8 hex characters of SHA-256, stable, never the input', () => {
    const tag = connectionTag('5e4f1b2a-session');
    assert.match(tag ?? '', /^[0-9a-f]{8}$/);
    assert.equal(connectionTag('5e4f1b2a-session'), tag);
    assert.notEqual(connectionTag('other'), tag);
    assert.equal(connectionTag(undefined), undefined);
    assert.equal(connectionTag(''), undefined);
  });

  it('clock text with milliseconds; result text', () => {
    assert.equal(clockText(new Date(2026, 10, 23, 8, 43, 59, 7).getTime()), '08:43:59.007');
    assert.equal(resultText(undefined), 'accepted');
    assert.equal(resultText(new ControlRefusedError('RATE_LIMITED')), 'refused (RATE_LIMITED)');
    assert.equal(resultText(new Error('x')), 'failed');
  });

  it('traced: one debug line per request, result passed through unchanged', async () => {
    const lines: string[] = [];
    let now = new Date(2026, 10, 23, 8, 43, 59, 100).getTime();
    const options = { log: { debug: (line: string) => lines.push(line) }, name: 'Garage', origin: 'Matter' as const, wallClock: () => now };
    assert.equal(await traced(options, 'on', undefined, async () => {
      now += 12;
      return 'ok';
    }), 'ok');
    await assert.rejects(traced(options, 'off', 'abcd1234', async () => {
      throw new ControlRefusedError('BUSY');
    }), ControlRefusedError);
    assert.deepEqual(lines, [
      'Garage: Matter on received at 08:43:59.100: accepted in 12 ms',
      'Garage: Matter off received at 08:43:59.112 [conn abcd1234]: refused (BUSY) in 0 ms',
    ]);
  });
});

describe('HAP onSet trace', () => {
  it('every set of "Recharge autorisée" is traced at debug level with a hashed connection tag, never the address', async () => {
    const fake = createApi();
    const { log, at } = createLog();
    const clock = new FakeClock();
    const charger = new FakeCharger();
    const config: PlatformConfig = {
      platform: PLATFORM_NAME, name: 'V2C Trydan', chargers: [{ name: 'Garage', host: '192.0.2.10', enableControl: true }], pollIntervalSeconds: 10,
    };
    new V2CTrydanPlatform(log, config, fake.api, { createClient: () => charger, scheduler: clock, now: () => clock.now });
    fake.emit('didFinishLaunching');
    await clock.advance(0);
    const outlet = fake.registered[0]?.getServiceById(hap.Service.Outlet, CONTROL_SUBTYPE);
    assert.ok(outlet);
    const connection = { sessionID: 'session-uuid-1', remoteAddress: '192.0.2.99' } as unknown as hap.HAPConnection;
    const on = outlet.getCharacteristic(hap.Characteristic.On);
    await on.handleSetRequest(false, connection);
    await assert.rejects(on.handleSetRequest(true, connection));
    const traces = at('debug').filter((line) => line.includes('received at'));
    const tag = connectionTag('session-uuid-1');
    assert.equal(traces.length, 2);
    const time = '\\d{2}:\\d{2}:\\d{2}\\.\\d{3}';
    assert.match(traces[0] ?? '', new RegExp(`^Garage: HomeKit set "Recharge autorisée" off received at ${time} \\[conn ${tag}\\]: accepted in \\d+ ms$`));
    assert.match(traces[1] ?? '', /: refused \(RATE_LIMITED\) in \d+ ms$/);
    assert.ok(!at('debug').concat(at('info'), at('warn')).some((line) => line.includes('192.0.2.99') || line.includes('session-uuid-1')));
    assert.ok(!at('info').some((line) => line.includes('received at')));
  });
});
