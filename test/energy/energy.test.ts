import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MAX_PLAUSIBLE_POWER_W, displayedChargePowerW, matterPowerValues } from '../../src/energy/chargePower.js';
import type { PowerInputs } from '../../src/energy/chargePower.js';
import { EnergyIntegrator } from '../../src/energy/energyIntegrator.js';
import { ENERGY_DIR, ENERGY_FILE, EnergyStore, MIN_WRITE_INTERVAL_MS } from '../../src/energy/energyStore.js';

function power(paused: boolean | undefined, chargePowerW: number, v?: number, a?: number): PowerInputs {
  return { paused, chargePowerW, voltageV: [v, undefined, undefined], currentA: [a, undefined, undefined] };
}

describe('displayed charging power (real test)', () => {
  it('paused: 0 W even when ChargePower still shows the pre-pause value', () => {
    assert.equal(displayedChargePowerW(power(true, 6945.3)), 0);
    assert.equal(displayedChargePowerW(power(true, 0)), 0);
  });

  it('not paused: raw ChargePower, no 100 W threshold; resumed at 0 W shows 0 W', () => {
    assert.equal(displayedChargePowerW(power(false, 6945.3)), 6945.3);
    assert.equal(displayedChargePowerW(power(false, 0)), 0);
    assert.equal(displayedChargePowerW(power(false, 50)), 50);
    assert.equal(displayedChargePowerW(power(undefined, 1254.55)), 1254.55);
  });

  it('aberrant values are not used', () => {
    for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, MAX_PLAUSIBLE_POWER_W + 1]) {
      assert.equal(displayedChargePowerW(power(false, value)), undefined, String(value));
    }
  });

  it('Matter values in milli-units; L1 voltage and current only when valid; paused current 0', () => {
    assert.deepEqual(matterPowerValues(power(false, 6937.02, 220.57, 31.25)), { activePower: 6_937_020, voltage: 220_570, activeCurrent: 31_250 });
    assert.deepEqual(matterPowerValues(power(true, 6945.3, 221, 31.26)), { activePower: 0, voltage: 221_000, activeCurrent: 0 });
    assert.deepEqual(matterPowerValues(power(false, 0, undefined, undefined)), { activePower: 0, voltage: null, activeCurrent: null });
    assert.deepEqual(matterPowerValues(power(false, 99_999, 0, -1)), { activePower: null, voltage: null, activeCurrent: null });
  });
});

describe('EnergyIntegrator', () => {
  it('7000 W for one hour, read every 10 s: 7000 Wh', () => {
    const integrator = new EnergyIntegrator({ maxGapMs: 30_000 });
    for (let t = 0; t <= 3_600_000; t += 10_000) {
      integrator.add(t, 7000);
    }
    assert.ok(Math.abs(integrator.totalWh - 7000) < 1e-9);
  });

  it('a gap longer than 3 intervals adds nothing; the next interval counts again', () => {
    const integrator = new EnergyIntegrator({ maxGapMs: 30_000 });
    integrator.add(0, 3600);
    integrator.add(30_000, 3600); // 30 Wh
    integrator.add(90_000, 3600); // 60 s gap: nothing
    integrator.add(100_000, 3600); // 10 Wh
    assert.ok(Math.abs(integrator.totalWh - 40) < 1e-9);
  });

  it('an unusable power value adds nothing and breaks the chain; interrupt() too', () => {
    const integrator = new EnergyIntegrator({ maxGapMs: 30_000 });
    integrator.add(0, 3600);
    integrator.add(10_000, undefined); // 10 Wh from the previous value
    integrator.add(20_000, 3600); // nothing: no previous value
    integrator.interrupt();
    integrator.add(30_000, 3600); // nothing
    integrator.add(40_000, 0); // 10 Wh
    assert.ok(Math.abs(integrator.totalWh - 20) < 1e-9);
  });

  it('never decreases: restored total, raiseTo only raises, clock going back adds nothing', () => {
    const integrator = new EnergyIntegrator({ maxGapMs: 30_000, initialWh: 1234.5 });
    assert.equal(integrator.totalWh, 1234.5);
    integrator.raiseTo(1000);
    assert.equal(integrator.totalWh, 1234.5);
    integrator.raiseTo(2000);
    assert.equal(integrator.totalWh, 2000);
    integrator.add(50_000, 7000);
    integrator.add(40_000, 7000);
    assert.equal(integrator.totalWh, 2000);
    assert.equal(new EnergyIntegrator({ maxGapMs: 1, initialWh: -5 }).totalWh, 0);
    assert.equal(new EnergyIntegrator({ maxGapMs: 1, initialWh: Number.NaN }).totalWh, 0);
  });
});

describe('EnergyStore', () => {
  const KEY = '0123456789';

  function withDir(run: (dir: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), 'v2c-energy-'));
    try {
      run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function store(dir: string, clock: { now: number }, errors: string[] = []) {
    return new EnergyStore({
      storagePath: dir, now: () => clock.now, wallClock: () => Date.UTC(2026, 10, 23, 9, 0, 0), onError: (operation) => errors.push(operation),
    });
  }

  it('missing file: empty, no error; flush writes <storage>/homebridge-v2c-trydan/energy.json atomically', () => {
    withDir((dir) => {
      const clock = { now: 0 };
      const errors: string[] = [];
      const s = store(dir, clock, errors);
      s.load();
      assert.equal(s.get(KEY), undefined);
      assert.equal(s.flush(), false, 'nothing to write');
      s.set(KEY, { chargeWh: 1234.5678 });
      assert.equal(s.flush(), true);
      assert.equal(s.path, join(dir, ENERGY_DIR, ENERGY_FILE));
      assert.deepEqual(readdirSync(join(dir, ENERGY_DIR)), [ENERGY_FILE], 'no temporary file left');
      assert.deepEqual(JSON.parse(readFileSync(s.path, 'utf8')),
        { version: 1, chargers: { [KEY]: { chargeWh: 1234.568, updatedAt: '2026-11-23T09:00:00.000Z' } } });
      const reloaded = store(dir, clock, errors);
      reloaded.load();
      assert.deepEqual(reloaded.get(KEY), { chargeWh: 1234.568 });
      assert.deepEqual(errors, []);
    });
  });

  it('at most one write every 15 min, unless forced', () => {
    withDir((dir) => {
      const clock = { now: 0 };
      const s = store(dir, clock);
      s.set(KEY, { chargeWh: 1 });
      assert.equal(s.flush(), true);
      clock.now = MIN_WRITE_INTERVAL_MS - 1;
      s.set(KEY, { chargeWh: 2 });
      assert.equal(s.flush(), false);
      assert.equal(s.flush(true), true);
      s.set(KEY, { chargeWh: 3 });
      clock.now += MIN_WRITE_INTERVAL_MS;
      assert.equal(s.flush(), true);
    });
  });

  it('the counter never goes back; invalid keys and values are ignored', () => {
    withDir((dir) => {
      const s = store(dir, { now: 0 });
      s.set(KEY, { chargeWh: 10 });
      s.set(KEY, { chargeWh: 5 });
      s.set('RAW-CHARGER-ID', { chargeWh: 1 });
      s.set('abcdef0123', { chargeWh: Number.NaN });
      assert.deepEqual(s.get(KEY), { chargeWh: 10 });
      assert.equal(s.get('RAW-CHARGER-ID'), undefined);
      assert.equal(s.get('abcdef0123'), undefined);
    });
  });

  it('houseWh ("Maison", 0.2.0): saved next to chargeWh, each field never goes back, optional when reading', () => {
    withDir((dir) => {
      const clock = { now: 0 };
      const s = store(dir, clock);
      s.set(KEY, { chargeWh: 10 });
      assert.deepEqual(s.get(KEY), { chargeWh: 10 }, 'no houseWh until one is given');
      s.set(KEY, { chargeWh: 10, houseWh: 5.12345 });
      s.set(KEY, { chargeWh: 12, houseWh: 3 });
      s.set(KEY, { chargeWh: 11, houseWh: Number.NaN });
      assert.deepEqual(s.get(KEY), { chargeWh: 12, houseWh: 5.12345 });
      assert.equal(s.flush(true), true);
      assert.deepEqual(JSON.parse(readFileSync(s.path, 'utf8')).chargers[KEY], { chargeWh: 12, houseWh: 5.123, updatedAt: '2026-11-23T09:00:00.000Z' });
      writeFileSync(s.path, JSON.stringify({ version: 1, chargers: { [KEY]: { chargeWh: 7, houseWh: -1 }, abcdef0123: { chargeWh: 1 } } }));
      const reloaded = store(dir, clock);
      reloaded.load();
      assert.deepEqual(reloaded.get(KEY), { chargeWh: 7 }, 'invalid houseWh dropped');
      assert.deepEqual(reloaded.get('abcdef0123'), { chargeWh: 1 }, 'a 0.1.1 entry');
    });
  });

  it('corrupt or foreign file: reported once, ignored; bad entries are skipped', () => {
    withDir((dir) => {
      mkdirSync(join(dir, ENERGY_DIR));
      const file = join(dir, ENERGY_DIR, ENERGY_FILE);
      writeFileSync(file, '{not json');
      const errors: string[] = [];
      const s = store(dir, { now: 0 }, errors);
      s.load();
      assert.deepEqual(errors, ['read']);
      writeFileSync(file, JSON.stringify({ version: 1, chargers: { [KEY]: { chargeWh: -1 }, abcdef0123: { chargeWh: 42 }, bad: { chargeWh: 1 } } }));
      const t = store(dir, { now: 0 });
      t.load();
      assert.equal(t.get(KEY), undefined);
      assert.deepEqual(t.get('abcdef0123'), { chargeWh: 42 });
      writeFileSync(file, JSON.stringify({ version: 2, chargers: { abcdef0123: { chargeWh: 42 } } }));
      const u = store(dir, { now: 0 });
      u.load();
      assert.equal(u.get('abcdef0123'), undefined, 'unknown format version');
    });
  });

  it('write error (storage path is a file): reported, never thrown', () => {
    withDir((dir) => {
      const blocker = join(dir, 'file');
      writeFileSync(blocker, 'x');
      const errors: string[] = [];
      const s = new EnergyStore({ storagePath: blocker, now: () => 0, onError: (operation) => errors.push(operation) });
      s.set(KEY, { chargeWh: 1 });
      assert.doesNotThrow(() => s.flush(true));
      assert.deepEqual(errors, ['write']);
      assert.equal(existsSync(join(blocker, ENERGY_DIR)), false);
    });
  });
});
