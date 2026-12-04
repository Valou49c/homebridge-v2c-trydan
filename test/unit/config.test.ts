import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { DEFAULT_POLL_INTERVAL_S, parseConfig } from '../../src/config.js';
import { LANGUAGES } from '../../src/i18n.js';
import { V2cConfigError } from '../../src/v2c/errors.js';

const GARAGE = { name: 'Garage', host: '192.0.2.10' };
const GARAGE_OUT = {
  ...GARAGE, enableControl: false, enableLockControl: false, enableScheduleControl: false, enableEnergy: false, enableHousePower: false,
  showSchedule: false,
};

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
    assert.deepEqual(result, { config: { chargers: [GARAGE_OUT], pollIntervalSeconds: 15, language: 'en' }, errors: [] });
  });

  it('trims names and hosts, and uses 10 s by default', () => {
    const result = parseConfig({ chargers: [{ name: '  Garage ', host: ' trydan.local ' }] });
    assert.deepEqual(result.config, {
      chargers: [{ name: 'Garage', host: 'trydan.local', enableControl: false, enableEnergy: false, enableHousePower: false,
        showSchedule: false, enableLockControl: false, enableScheduleControl: false }],
      pollIntervalSeconds: DEFAULT_POLL_INTERVAL_S,
      language: 'en',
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
    assert.deepEqual(parseConfig({ chargers: [] }), { config: { chargers: [], pollIntervalSeconds: 10, language: 'en' }, errors: [] });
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
    assert.deepEqual(result.config.chargers, [GARAGE_OUT, { name: 'B', host: 'Trydan', enableControl: false, enableEnergy: false, enableHousePower: false,
      showSchedule: false, enableLockControl: false, enableScheduleControl: false }]);
    assert.deepEqual(errorsOf({ chargers: [GARAGE, { name: 'Copy', host: '192.0.2.10' }] }), ['chargers[1].host DUPLICATE_HOST']);
  });

  it('an invalid entry among valid ones is skipped, the others continue', () => {
    const second = { name: 'Carport', host: '192.0.2.11' };
    const result = parseConfig({ chargers: [GARAGE, { name: 'Bad', host: 'http://x' }, second] });
    assert.deepEqual(result.config.chargers, [GARAGE_OUT, { ...second, enableControl: false, enableEnergy: false, enableHousePower: false,
      showSchedule: false, enableLockControl: false, enableScheduleControl: false }]);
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

describe('parseConfig: enableLockControl and enableScheduleControl', () => {
  it('false by default, per charger, independent of enableControl; other types -> false with INVALID_TYPE', () => {
    const result = parseConfig({ chargers: [{ ...GARAGE, enableLockControl: true }, { name: 'Carport', host: '192.0.2.11', enableScheduleControl: true }] });
    assert.deepEqual(result.config.chargers.map((charger) => [charger.enableControl, charger.enableLockControl, charger.enableScheduleControl]),
      [[false, true, false], [false, false, true]]);
    for (const value of ['true', 1, null, {}]) {
      const invalid = parseConfig({ chargers: [{ ...GARAGE, enableLockControl: value, enableScheduleControl: value }] });
      assert.deepEqual([invalid.config.chargers[0]?.enableLockControl, invalid.config.chargers[0]?.enableScheduleControl], [false, false]);
      assert.deepEqual(invalid.errors.map((error) => `${error.field} ${error.reason}`),
        ['chargers[0].enableLockControl INVALID_TYPE', 'chargers[0].enableScheduleControl INVALID_TYPE']);
    }
  });
});

describe('parseConfig: showSchedule', () => {
  it('false by default, per charger; other types -> false with INVALID_TYPE', () => {
    assert.equal(parseConfig({ chargers: [GARAGE] }).config.chargers[0]?.showSchedule, false);
    const result = parseConfig({ chargers: [{ ...GARAGE, showSchedule: true }, { name: 'Carport', host: '192.0.2.11' }] });
    assert.deepEqual(result.config.chargers.map((charger) => charger.showSchedule), [true, false]);
    assert.deepEqual(result.errors, []);
    for (const value of ['true', 1, null]) {
      const invalid = parseConfig({ chargers: [{ ...GARAGE, showSchedule: value }] });
      assert.equal(invalid.config.chargers[0]?.showSchedule, false);
      assert.deepEqual(invalid.errors.map((error) => `${error.field} ${error.reason}`), ['chargers[0].showSchedule INVALID_TYPE']);
    }
  });
});

describe('parseConfig: language', () => {
  it('en by default; en, fr and es accepted', () => {
    assert.equal(parseConfig({ chargers: [GARAGE] }).config.language, 'en');
    for (const language of ['en', 'fr', 'es']) {
      const result = parseConfig({ chargers: [GARAGE], language });
      assert.equal(result.config.language, language);
      assert.deepEqual(result.errors, []);
    }
  });

  it('an unknown value or another type: reported, and en', () => {
    for (const [language, reason] of [['de', 'UNSUPPORTED_VALUE'], ['FR', 'UNSUPPORTED_VALUE'], ['', 'UNSUPPORTED_VALUE'], [1, 'INVALID_TYPE'],
      [null, 'INVALID_TYPE']] as const) {
      const result = parseConfig({ chargers: [GARAGE], language });
      assert.equal(result.config.language, 'en', String(language));
      assert.deepEqual(errorsOf({ chargers: [GARAGE], language }), [`language ${reason}`]);
      assert.equal(result.config.chargers.length, 1, 'the chargers are kept');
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
    const flags = Object.keys(parseConfig({ chargers: [GARAGE] }).config.chargers[0] ?? {}).filter((key) => key !== 'name' && key !== 'host');
    assert.deepEqual(flags, ['enableControl', 'enableLockControl', 'enableScheduleControl', 'enableEnergy', 'enableHousePower', 'showSchedule']);
    const items = schema.layout.find((entry) => entry.key === 'chargers')?.items ?? [];
    for (const flag of flags) {
      assert.equal(properties[flag]?.type, 'boolean', flag);
      assert.equal(properties[flag]?.default, false, flag);
      assert.ok(items.includes(`chargers[].${flag}`), flag);
    }
    assert.match(properties.enableHousePower?.condition?.functionBody ?? '', /enableEnergy === true/);
  });

  it('declares exactly these charger fields', () => {
    const schema = JSON.parse(readFileSync(new URL('../../../config.schema.json', import.meta.url), 'utf8')) as {
      schema: { properties: { chargers: { items: { properties: Record<string, unknown> } } } };
    };
    assert.deepEqual(Object.keys(schema.schema.properties.chargers.items.properties).sort(),
      ['enableControl', 'enableEnergy', 'enableHousePower', 'enableLockControl', 'enableScheduleControl', 'host', 'name', 'showSchedule']);
  });

  it('declares language: a dropdown of exactly the parsed languages, en by default, in the layout', () => {
    const schema = JSON.parse(readFileSync(new URL('../../../config.schema.json', import.meta.url), 'utf8')) as {
      schema: { properties: Record<string, { type?: string; default?: unknown; oneOf?: { title: string; enum: string[] }[] }> };
      layout: (string | { items?: string[] })[];
    };
    const language = schema.schema.properties.language;
    assert.equal(language?.type, 'string');
    assert.equal(language?.default, 'en');
    assert.deepEqual(language?.oneOf?.map((option) => option.enum).flat(), [...LANGUAGES]);
    assert.ok(language?.oneOf?.every((option) => option.title.trim() !== '' && option.enum.length === 1));
    assert.ok(schema.layout.includes('language'));
    const parsedKeys = Object.keys(parseConfig({ chargers: [GARAGE] }).config).filter((key) => key !== 'chargers');
    for (const key of parsedKeys) {
      assert.ok(key in schema.schema.properties, key);
    }
  });

  it('required only in the JSON Schema array form (Homebridge verification); chargers need name and host', () => {
    const schema = JSON.parse(readFileSync(new URL('../../../config.schema.json', import.meta.url), 'utf8')) as {
      schema: { properties: { chargers: { items: { required?: unknown } } } };
    };
    const misplaced: string[] = [];
    const walk = (node: unknown, path: string): void => {
      if (Array.isArray(node)) {
        node.forEach((item, index) => walk(item, `${path}[${index}]`));
      } else if (typeof node === 'object' && node !== null) {
        for (const [key, value] of Object.entries(node)) {
          if (key === 'required' && !(Array.isArray(value) && value.every((entry) => typeof entry === 'string'))) {
            misplaced.push(`${path}.required`);
          }
          walk(value, `${path}.${key}`);
        }
      }
    };
    walk(schema, '$');
    assert.deepEqual(misplaced, []);
    assert.deepEqual(schema.schema.properties.chargers.items.required, ['name', 'host']);
    // Consistent with parseConfig: name and host are the fields whose absence makes an entry invalid
    for (const field of ['name', 'host']) {
      const entry: Record<string, string> = { name: 'Garage', host: '192.0.2.10' };
      delete entry[field];
      const result = parseConfig({ chargers: [entry] });
      assert.deepEqual(result.config.chargers, [], field);
      assert.deepEqual(result.errors.map((error) => `${error.field} ${error.reason}`), [`chargers[0].${field} MISSING`]);
    }
  });

  it('header: independence notice and the three controls', () => {
    const schema = JSON.parse(readFileSync(new URL('../../../config.schema.json', import.meta.url), 'utf8')) as { headerDisplay: string };
    assert.match(schema.headerDisplay, /not affiliated with or endorsed by V2C/);
    for (const control of ['pause and resume', 'Charger lock', 'Charge now']) {
      assert.ok(schema.headerDisplay.includes(control), control);
    }
    assert.doesNotMatch(schema.headerDisplay, /pausing and resuming is then the only change/);
  });

  it('titles and descriptions in English (no French left in the form)', () => {
    const text = readFileSync(new URL('../../../config.schema.json', import.meta.url), 'utf8');
    assert.doesNotMatch(text.replace(/"(?:Français)"/g, ''), /[àâçéèêëîïôûùüÿœ«»]/i);
  });
});
