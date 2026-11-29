import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import type { API, Logging, PlatformConfig } from 'homebridge';

import { V2CTrydanPlatform } from '../../src/platform.js';
import { PLATFORM_NAME } from '../../src/settings.js';

type Level = 'info' | 'warn' | 'error' | 'debug' | 'success' | 'log';

function createFakes() {
  const logs: { level: Level; message: string }[] = [];
  const listeners: { event: string; handler: () => void }[] = [];
  const record = (level: Level) => (...args: unknown[]) => {
    logs.push({ level, message: args.map(String).join(' ') });
  };
  const log = {
    info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug'), success: record('success'), log: record('log'),
  } as unknown as Logging;
  const api = {
    on: (event: string, handler: () => void) => {
      listeners.push({ event, handler });
    },
  } as unknown as API;
  return { log, api, logs, listeners };
}

function config(extra: Record<string, unknown>): PlatformConfig {
  return { platform: PLATFORM_NAME, name: 'V2C Trydan', ...extra };
}

describe('V2CTrydanPlatform activation', () => {
  const inactive: [string, Record<string, unknown>][] = [
    ['no chargers key', {}],
    ['empty chargers', { chargers: [] }],
    ['only invalid chargers', { chargers: [{ name: 'A', host: 'http://bad' }, { name: 'B' }] }],
    ['chargers not an array', { chargers: 'x' }],
  ];
  for (const [label, extra] of inactive) {
    const none = !('chargers' in extra) || (Array.isArray(extra.chargers) && extra.chargers.length === 0);
    it(`stays inactive with ${label}: one warning, ${none ? 'only the removal of the cache at launch' : 'no handler, cache kept'}`, () => {
      const { log, api, logs, listeners } = createFakes();
      new V2CTrydanPlatform(log, config(extra), api);
      assert.deepEqual(listeners.map((listener) => listener.event), none ? ['didFinishLaunching'] : []);
      assert.equal(logs.length, 1);
      assert.equal(logs[0]?.level, 'warn');
      assert.match(logs[0]?.message ?? '', /No valid charger configured/);
      assert.equal(/Cached accessories are kept; to remove them, empty the chargers list\./.test(logs[0]?.message ?? ''), !none);
    });
  }

  it('starts with one valid charger and warns about the invalid ones without their values', () => {
    const { log, api, logs, listeners } = createFakes();
    new V2CTrydanPlatform(log, config({ chargers: [{ name: 'Garage', host: '192.0.2.10' }, { name: 'Bad', host: 'http://private-value' }] }), api);
    assert.ok(listeners.some((listener) => listener.event === 'didFinishLaunching'));
    const warnings = logs.filter((entry) => entry.level === 'warn');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]?.message ?? '', /chargers\[1\]\.host \(INVALID_HOST\)/);
    assert.ok(!logs.some((entry) => entry.message.includes('private-value')));
  });
});
