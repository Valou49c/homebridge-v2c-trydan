import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { DEFAULT_POLL_INTERVAL_S, parseConfig } from '../../src/config.js';
import { V2cConfigError } from '../../src/v2c/errors.js';

const GARAGE = { name: 'Garage', host: '192.0.2.10' };
const GARAGE_OUT = { ...GARAGE, enableControl: false, enableEnergy: false, enableHousePower: false };

function errorsOf(raw: unknown): string[] {
  return parseConfig(raw).errors.map((error) => {
    assert.ok(error instanceof V2cConfigError);
    assert.equal(error.code, 'V2C_CONFIG');
    return `${error.field} ${error.reason}`;
  });
}

describe('parseConfig', () => {
  it('accepts a valid configuration', () => {
    const result = parseConfig({ platform: 'V2CTrydan', name: 'V2C Trydan', chargers: [GARAGE], pollIntervalSeconds: 15 });
    assert.deepEqual(result, { config: { chargers: [GARAGE_OUT], pollIntervalSeconds: 15 }, errors: [] });
  });

  it('trims names and hosts, and uses 10 s by default', () => {
    const result = parseConfig({ chargers: [{ name: '  Garage ', host: ' trydan.local ' }] });
    assert.deepEqual(result.config, {
      chargers: [{ name: 'Garage', host: 'trydan.local', enableControl: false, enableEnergy: false, enableHousePower: false }],
      pollIntervalSeconds: DEFAULT_POLL_INTERVAL_S,
    });
    assert.deepEqual(result.errors, []);
  });

  it('absent or non-object configuration -> no charger', () => {
    for (const raw of [undefined, null, 42, 'x', []]) {
      const result = parseConfig(raw);
      assert.deepEqual(result.config.chargers, []);
      assert.deepEqual(errorsOf(raw), ['(config) INVALID_TYPE']);
    }
  });

  it('empty configuration, chargers absent, not an array or empty', () => {
    assert.deepEqual(errorsOf({}), ['chargers MISSING']);
    assert.deepEqual(errorsOf({ platform: 'V2CTrydan', name: 'V2C Trydan' }), ['chargers MISSING']);
    assert.deepEqual(errorsOf({ chargers: GARAGE }), ['chargers INVALID_TYPE']);
    assert.deepEqual(parseConfig({ chargers: [] }), { config: { chargers: [], pollIntervalSeconds: 10 }, errors: [] });
  });

  it('invalid host values', () => {
    for (const host of ['', 'http://192.0.2.10', '192.0.2.10:80', '1.2.3.4/write/Paused=1', 'user@host', '::1', '256.1.1.1']) {
      assert.deepEqual(errorsOf({ chargers: [{ name: 'A', host }] }), ['chargers[0].host INVALID_HOST'], host);
    }
    assert.deepEqual(errorsOf({ chargers: [{ name: 'A', host: 42 }] }), ['chargers[0].host INVALID_TYPE']);
    assert.deepEqual(errorsOf({ chargers: [{ name: 'A' }] }), ['chargers[0].host MISSING']);
  });

  it('127.0.0.1:<port> is accepted (development fake charger), a port on any other address is not', () => {
    assert.deepEqual(parseConfig({ chargers: [{ name: 'Fake', host: '127.0.0.1:8080' }] }).config.chargers.map((c) => c.host), ['127.0.0.1:8080']);
    for (const host of ['192.0.2.10:8080', 'localhost:8080', '127.0.0.2:8080', '127.0.0.1:99999']) {
      assert.deepEqual(errorsOf({ chargers: [{ name: 'A', host }] }), ['chargers[0].host INVALID_HOST'], host);
    }
  });

  it('invalid names and entries', () => {
    assert.deepEqual(errorsOf({ chargers: [{ host: '192.0.2.10' }] }), ['chargers[0].name MISSING']);
    assert.deepEqual(errorsOf({ chargers: [{ name: '  ', host: '192.0.2.10' }] }), ['chargers[0].name INVALID_TYPE']);
    assert.deepEqual(errorsOf({ chargers: ['192.0.2.10', null] }), ['chargers[0] INVALID_TYPE', 'chargers[1] INVALID_TYPE']);
    assert.deepEqual(errorsOf({ chargers: [{}] }), ['chargers[0].name MISSING', 'chargers[0].host MISSING']);
  });

  it('duplicate hosts (case-insensitive): the first entry is kept', () => {
    const result = parseConfig({ chargers: [GARAGE, { name: 'Copy', host: '192.0.2.10' }, { name: 'B', host: 'Trydan' }, { name: 'C', host: 'trydan' }] });
    assert.deepEqual(result.config.chargers, [GARAGE_OUT, { name: 'B', host: 'Trydan', enableControl: false, enableEnergy: false, enableHousePower: false }]);
    assert.deepEqual(errorsOf({ chargers: [GARAGE, { name: 'Copy', host: '192.0.2.10' }] }), ['chargers[1].host DUPLICATE_HOST']);
  });

  it('an invalid entry among valid ones is skipped, the others continue', () => {
    const second = { name: 'Carport', host: '192.0.2.11' };
    const result = parseConfig({ chargers: [GARAGE, { name: 'Bad', host: 'http://x' }, second] });
    assert.deepEqual(result.config.chargers, [GARAGE_OUT, { ...second, enableControl: false, enableEnergy: false, enableHousePower: false }]);
    assert.deepEqual(result.errors.map((error) => error.field), ['chargers[1].host']);
  });

  it('pollIntervalSeconds out of range is clamped to 5 or 300', () => {
    assert.equal(parseConfig({ chargers: [GARAGE], pollIntervalSeconds: 1 }).config.pollIntervalSeconds, 5);
    assert.equal(parseConfig({ chargers: [GARAGE], pollIntervalSeconds: 3600 }).config.pollIntervalSeconds, 300);
    assert.deepEqual(errorsOf({ chargers: [GARAGE], pollIntervalSeconds: -10 }), ['pollIntervalSeconds OUT_OF_RANGE']);
    assert.equal(parseConfig({ chargers: [GARAGE], pollIntervalSeconds: 5 }).errors.length, 0);
    assert.equal(parseConfig({ chargers: [GARAGE], pollIntervalSeconds: 300 }).errors.length, 0);
  });

  it('pollIntervalSeconds of the wrong type falls back to 10 s', () => {
    for (const value of ['10', null, NaN, Infinity, true, {}]) {
      const result = parseConfig({ chargers: [GARAGE], pollIntervalSeconds: value });
      assert.equal(result.config.pollIntervalSeconds, 10);
      assert.deepEqual(result.errors.map((error) => `${error.field} ${error.reason}`), ['pollIntervalSeconds INVALID_TYPE']);
    }
  });

  it('messages never contain the value entered', () => {
    const secretish = 'my-private-host-value';
    const raw = { chargers: [{ name: 'A', host: `http://${secretish}` }, { name: 'B', host: '1.2.3.4/write/Paused=1' }], pollIntervalSeconds: 99999 };
    for (const error of parseConfig(raw).errors) {
      assert.ok(!error.message.includes(secretish));
      assert.ok(!error.message.includes('Paused=1'));
      assert.ok(!error.message.includes('99999'));
    }
  });

  it('enableControl: absent or false -> false; true -> true; other types -> false with INVALID_TYPE', () => {
    assert.equal(parseConfig({ chargers: [GARAGE] }).config.chargers[0]?.enableControl, false);
    assert.equal(parseConfig({ chargers: [{ ...GARAGE, enableControl: false }] }).config.chargers[0]?.enableControl, false);
    assert.equal(parseConfig({ chargers: [{ ...GARAGE, enableControl: true }] }).config.chargers[0]?.enableControl, true);
    for (const value of ['true', 1, null, {}]) {
      const result = parseConfig({ chargers: [{ ...GARAGE, enableControl: value }] });
      assert.equal(result.config.chargers[0]?.enableControl, false, JSON.stringify(value));
      assert.deepEqual(result.errors.map((error) => `${error.field} ${error.reason}`), ['chargers[0].enableControl INVALID_TYPE']);
    }
  });

  it('enableControl is per charger', () => {
    const result = parseConfig({ chargers: [{ ...GARAGE, enableControl: true }, { name: 'Carport', host: '192.0.2.11' }] });
    assert.deepEqual(result.config.chargers.map((charger) => charger.enableControl), [true, false]);
  });

  it('enableEnergy: false by default, per charger, independent of enableControl; other types -> false with INVALID_TYPE', () => {
    assert.equal(parseConfig({ chargers: [GARAGE] }).config.chargers[0]?.enableEnergy, false);
    const result = parseConfig({ chargers: [{ ...GARAGE, enableEnergy: true }, { name: 'Carport', host: '192.0.2.11', enableControl: true }] });
    assert.deepEqual(result.config.chargers.map((charger) => [charger.enableControl, charger.enableEnergy]), [[false, true], [true, false]]);
    for (const value of ['true', 1, null]) {
      const invalid = parseConfig({ chargers: [{ ...GARAGE, enableEnergy: value }] });
      assert.equal(invalid.config.chargers[0]?.enableEnergy, false);
      assert.deepEqual(invalid.errors.map((error) => `${error.field} ${error.reason}`), ['chargers[0].enableEnergy INVALID_TYPE']);
    }
  });

  it('enableHousePower: false by default, per charger, parsed even without enableEnergy; other types -> false with INVALID_TYPE', () => {
    assert.equal(parseConfig({ chargers: [GARAGE] }).config.chargers[0]?.enableHousePower, false);
    const result = parseConfig({
      chargers: [{ ...GARAGE, enableEnergy: true, enableHousePower: true }, { name: 'Carport', host: '192.0.2.11', enableHousePower: true }],
    });
    assert.deepEqual(result.config.chargers.map((charger) => [charger.enableEnergy, charger.enableHousePower]), [[true, true], [false, true]]);
    assert.deepEqual(result.errors, []);
    for (const value of ['true', 1, null]) {
      const invalid = parseConfig({ chargers: [{ ...GARAGE, enableHousePower: value }] });
      assert.equal(invalid.config.chargers[0]?.enableHousePower, false);
      assert.deepEqual(invalid.errors.map((error) => `${error.field} ${error.reason}`), ['chargers[0].enableHousePower INVALID_TYPE']);
    }
  });
});

describe('config.schema.json', () => {
  it('declares every charger flag parsed by parseConfig, false by default, in the layout; enableHousePower shown only with enableEnergy', () => {
    const schema = JSON.parse(readFileSync(new URL('../../../config.schema.json', import.meta.url), 'utf8')) as {
      schema: { properties: { chargers: { items: { properties: Record<string, { type: string; default: unknown; condition?: { functionBody: string } }> } } } };
      layout: { key?: string; items?: string[] }[];
    };
    const properties = schema.schema.properties.chargers.items.properties;
    const flags = Object.keys(parseConfig({ chargers: [GARAGE] }).config.chargers[0] ?? {}).filter((key) => key.startsWith('enable'));
    assert.deepEqual(flags, ['enableControl', 'enableEnergy', 'enableHousePower']);
    const items = schema.layout.find((entry) => entry.key === 'chargers')?.items ?? [];
    for (const flag of flags) {
      assert.equal(properties[flag]?.type, 'boolean', flag);
      assert.equal(properties[flag]?.default, false, flag);
      assert.ok(items.includes(`chargers[].${flag}`), flag);
    }
    assert.match(properties.enableHousePower?.condition?.functionBody ?? '', /enableEnergy === true/);
  });
});
