import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';

import {
  CYCLE_CONNECTED_MS, CYCLE_UNPLUGGED_MS, FAKE_CHARGER_COMMANDS, FLAKY_DROP_DELAY_MS, FLAKY_DROP_PROBABILITY, FLAKY_MAX_DELAY_MS, FakeCharger,
  HOUSE_LAG_MS, HOUSE_MAX_W, HOUSE_MIN_W, HOUSE_STEP_W, LISTEN_HOST, MAX_POWER_W, PAUSE_LAG_MS, RAMP_MS, RESUME_DELAY_MS, SCENARIOS, flakyDelayMs,
  houseBaseW, parseArgs, startFakeCharger,
} from '../../scripts/lib/fake-charger.mjs';
import { housePowerW } from '../../src/energy/housePower.js';
import { confirmFlag, confirmPaused } from '../../src/v2c/confirmPaused.js';
import { TimeoutError } from '../../src/v2c/errors.js';
import { DEFAULT_TIMEOUT_MS, LocalV2cClient } from '../../src/v2c/localClient.js';
import { parseRealTimeData } from '../../src/v2c/parseRealTimeData.js';
import { ChargeState } from '../../src/v2c/types.js';

const servers: Server[] = [];
after(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

describe('scripts/lib/fake-charger.mjs: alerts typed in its terminal', () => {
  it('SlaveError, Locked, Timer and ChargeState 4, 5, 6 from the next reading; parsed without warnings', () => {
    const charger = new FakeCharger('charging', 0);
    const before = parseRealTimeData(charger.payload(0)).state;
    assert.deepEqual([before.slaveError?.code, before.disabled, before.timerEnabled], [0, false, false]);
    for (const line of ['slave 7', 'locked 1', 'timer 1', 'state 6']) {
      assert.match(charger.command(line), /^ok: /, line);
    }
    const reading = parseRealTimeData(charger.payload(1000));
    assert.deepEqual(reading.warnings, []);
    assert.deepEqual([reading.state.slaveError, reading.state.disabled, reading.state.timerEnabled],
      [{ code: 7, label: 'Slave not found' }, true, true]);
    assert.equal(reading.state.chargeState, ChargeState.VentilationRequired);
    assert.equal(reading.state.chargePowerW, 0, 'no power in a forced fault state');
    for (const [code, state] of [['4', ChargeState.Fault], ['5', ChargeState.Error]] as const) {
      charger.command(`state ${code}`);
      assert.equal(parseRealTimeData(charger.payload(2000)).state.chargeState, state);
    }
    charger.command('state auto');
    charger.command('slave 0');
    charger.command('locked 0');
    const back = parseRealTimeData(charger.payload(3000)).state;
    assert.equal(back.chargeState, ChargeState.Charging);
    assert.equal(back.chargePowerW, MAX_POWER_W);
    assert.deepEqual([back.slaveError?.code, back.disabled, back.timerEnabled], [0, false, true]);
    assert.equal(charger.command('status'), 'SlaveError 0, Locked 0, Timer 1, ChargeState from the scenario');
  });

  it('anything else is refused and changes nothing', () => {
    const charger = new FakeCharger('idle', 0);
    for (const line of ['slave', 'slave -1', 'slave 100', 'slave x', 'locked 2', 'timer yes', 'state 2', 'state 3', 'locked 1 2', 'write Paused=1', 'rm']) {
      assert.match(charger.command(line), /^(unknown command|unexpected argument)/, line);
    }
    assert.equal(charger.command(''), '');
    assert.equal(charger.command('help'), FAKE_CHARGER_COMMANDS);
    assert.equal(charger.command('status'), 'SlaveError 0, Locked 0, Timer 0, ChargeState from the scenario');
  });
});

describe('scripts/lib/fake-charger.mjs: simulation', () => {
  it('payloads parse with the plugin parser, without warnings', () => {
    for (const scenario of ['cycle', 'direct', 'idle', 'connected', 'charging', 'paused', 'flaky']) {
      const reading = parseRealTimeData(new FakeCharger(scenario, 0).payload(0));
      assert.deepEqual(reading.warnings, [], scenario);
    }
  });

  it('pause: state C kept, ChargePower lags 15 s then 0; resume: 0 W for 5 s, then ramps up over 20 s', () => {
    const charger = new FakeCharger('charging', 0);
    assert.equal(charger.power(0), MAX_POWER_W);
    charger.setPaused(1, 1000);
    const paused = parseRealTimeData(charger.payload(2000)).state;
    assert.equal(paused.chargeState, ChargeState.Charging);
    assert.equal(paused.paused, true);
    assert.equal(paused.chargePowerW, MAX_POWER_W, 'not refreshed yet');
    assert.equal(charger.power(1000 + PAUSE_LAG_MS), 0);
    charger.setPaused(0, 30_000);
    assert.equal(charger.power(30_000 + RESUME_DELAY_MS - 1), 0);
    assert.ok(charger.power(30_000 + RESUME_DELAY_MS + RAMP_MS / 2) > 0);
    assert.equal(charger.power(30_000 + RESUME_DELAY_MS + RAMP_MS), MAX_POWER_W);
  });

  it('HousePower includes the charge; ChargeEnergy accumulates, resets when unplugged (cycle)', () => {
    const charger = new FakeCharger('cycle', 0);
    assert.equal(charger.payload(0).ChargeState, 0);
    assert.equal(charger.payload(CYCLE_UNPLUGGED_MS).ChargeState, 1);
    const start = CYCLE_UNPLUGGED_MS + CYCLE_CONNECTED_MS;
    assert.equal(charger.payload(start).ChargeState, 2);
    let t = start;
    for (; t <= start + 3_600_000; t += 10_000) {
      charger.payload(t);
    }
    const last = charger.payload(t);
    assert.equal(last.HousePower, Math.round((houseBaseW(t) + MAX_POWER_W) * 100) / 100);
    assert.equal(last.GridPower, last.HousePower);
    assert.ok(Math.abs(Number(last.ChargeEnergy) - 7.1) < 0.1, `about 7.1 kWh, got ${String(last.ChargeEnergy)}`);
  });

  it('house load: varies between 400 and 950 W, plus a 2 kW step 3 min every 15 min (not a constant)', () => {
    const values = Array.from({ length: 90 }, (_, minute) => houseBaseW(minute * 60_000));
    const wave = values.filter((value) => value < HOUSE_STEP_W);
    assert.ok(Math.min(...wave) >= HOUSE_MIN_W && Math.max(...wave) <= HOUSE_MAX_W);
    assert.ok(Math.max(...wave) - Math.min(...wave) > 400, 'variable');
    assert.equal(values.filter((value) => value >= HOUSE_STEP_W).length, 18, '3 min every 15 min over 90 min');
  });

  it('cycle: after a pause ChargePower drops before HousePower: a few seconds of about 7 kW of "house" (subtract)', () => {
    const charger = new FakeCharger('charging', 0);
    charger.setPaused(1, 60_000);
    const house = (at: number) => {
      const state = parseRealTimeData(charger.payload(at)).state;
      return Math.round((housePowerW(state, 'subtract') ?? Number.NaN) - houseBaseW(at));
    };
    assert.equal(house(60_000 + PAUSE_LAG_MS - 1000), 0, 'both still include the charge');
    assert.equal(house(60_000 + PAUSE_LAG_MS + 1000), MAX_POWER_W, 'ChargePower 0, HousePower not yet');
    assert.equal(house(60_000 + PAUSE_LAG_MS + HOUSE_LAG_MS + 1000), 0, 'both refreshed');
  });

  it('direct: HousePower is the house only (GridPower = house + charge); the direct strategy finds it', () => {
    const charger = new FakeCharger('direct', 0);
    const at = CYCLE_UNPLUGGED_MS + CYCLE_CONNECTED_MS;
    charger.payload(at);
    const later = at + RESUME_DELAY_MS + RAMP_MS + 60_000;
    const payload = charger.payload(later);
    assert.equal(payload.ChargePower, MAX_POWER_W);
    assert.equal(payload.HousePower, houseBaseW(later));
    assert.equal(payload.GridPower, Math.round((houseBaseW(later) + MAX_POWER_W) * 100) / 100);
    assert.equal(housePowerW(parseRealTimeData(payload).state, 'direct'), houseBaseW(later));
    assert.equal(housePowerW(parseRealTimeData(payload).state, 'subtract'), 0, 'the wrong strategy shows 0 W');
  });

  it('arguments: port 1024-65535 only, known scenarios only', () => {
    assert.deepEqual(parseArgs([]), { port: 8080, scenario: 'cycle' });
    assert.deepEqual(parseArgs(['--port', '18080', '--scenario', 'paused']), { port: 18080, scenario: 'paused' });
    assert.deepEqual(parseArgs(['--scenario', 'direct']), { port: 8080, scenario: 'direct' });
    assert.deepEqual(parseArgs(['--scenario', 'flaky']), { port: 8080, scenario: 'flaky' });
    const invalid = [
      ['--port', '80'], ['--port', '0'], ['--port', '70000'], ['--port', 'x'], ['--scenario', 'other'], ['--host', '203.0.113.50'], ['203.0.113.50'],
    ];
    for (const argv of invalid) {
      assert.equal(typeof parseArgs(argv), 'string', argv.join(' '));
    }
  });
});

describe('scripts/lib/fake-charger.mjs: server', () => {
  async function start(scenario: string) {
    const started = await startFakeCharger({ port: 0, scenario });
    servers.push(started.server);
    return started;
  }

  it('listens on 127.0.0.1 only', async () => {
    const { server } = await start('idle');
    const address = server.address();
    assert.ok(typeof address === 'object' && address !== null);
    assert.equal(address.address, LISTEN_HOST);
  });

  it('the plugin client (host 127.0.0.1:<port>) reads it, pauses it and confirms by read-back', async () => {
    const { port } = await start('charging');
    const client = new LocalV2cClient({ host: `127.0.0.1:${port}`, allowWrites: true, timeoutMs: 2000 });
    const before = await client.getRealTimeData();
    assert.equal(before.state.paused, false);
    assert.equal(before.deviceId, 'FAKE_CHARGER_1');
    const write = await client.setPaused(true);
    assert.equal(write.status, 200);
    const confirmation = await confirmPaused(() => client.getRealTimeData({ fresh: true }), true, { sleep: async () => undefined });
    assert.equal(confirmation.confirmed, true);
  });

  it('Locked and Timer writes set the field only (no simulated interaction); the client confirms them by read-back', async () => {
    const { port, charger } = await start('charging');
    const client = new LocalV2cClient({ host: `127.0.0.1:${port}`, allowWrites: true, timeoutMs: 2000 });
    const sleep = async () => undefined;
    const before = charger.payload(Date.now());
    assert.equal((await client.setLocked(true)).status, 200);
    assert.equal((await confirmFlag(() => client.getRealTimeData({ fresh: true }), 'disabled', true, { sleep })).confirmed, true);
    assert.equal((await client.setTimer(true)).status, 200);
    const reading = await client.getRealTimeData({ fresh: true });
    assert.deepEqual({ disabled: reading.state.disabled, timer: reading.state.timerEnabled }, { disabled: true, timer: true });
    // Nothing else changes: still charging, not paused
    const after = charger.payload(Date.now());
    assert.deepEqual([after.ChargeState, after.Paused], [before.ChargeState, before.Paused]);
    assert.ok(Number(after.ChargePower) > 0);
    await client.setLocked(false);
    await client.setTimer(false);
    assert.deepEqual([charger.payload(Date.now()).Locked, charger.payload(Date.now()).Timer], [0, 0]);
  });

  it('other keywords or values are refused (403) and change nothing; other paths 404; other methods 405', async () => {
    const { port, charger } = await start('charging');
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(`${base}/write/Intensity=6`)).status, 403);
    assert.equal((await fetch(`${base}/write/Paused=2`)).status, 403);
    for (const path of ['Locked=2', 'Timer=-1', 'Locked=', 'Timer=1%200', 'locked=1']) {
      assert.equal((await fetch(`${base}/write/${path}`)).status, 403, path);
    }
    assert.deepEqual([charger.payload(Date.now()).Locked, charger.payload(Date.now()).Timer], [0, 0]);
    assert.equal((await fetch(`${base}/read/Paused`)).status, 404);
    assert.equal((await fetch(`${base}/RealTimeData`, { method: 'POST' })).status, 405);
    assert.equal(charger.payload(Date.now()).Paused, 0);
  });
});

describe('scripts/lib/fake-charger.mjs: flaky scenario', () => {
  it('is a known scenario; same states as cycle', () => {
    assert.ok(SCENARIOS.includes('flaky'));
    const flaky = new FakeCharger('flaky', 0);
    const cycle = new FakeCharger('cycle', 0);
    for (const at of [0, CYCLE_UNPLUGGED_MS + 1, CYCLE_UNPLUGGED_MS + CYCLE_CONNECTED_MS + 60_000]) {
      assert.deepEqual(flaky.payload(at), cycle.payload(at), String(at));
    }
  });

  it('delays: half of the requests after 10 s (beyond the plugin timeout), the others after 0 to 4.5 s', () => {
    assert.equal(FLAKY_DROP_PROBABILITY, 0.5);
    assert.equal(FLAKY_DROP_DELAY_MS, 10_000);
    assert.equal(FLAKY_MAX_DELAY_MS, 4_500);
    assert.ok(FLAKY_DROP_DELAY_MS > DEFAULT_TIMEOUT_MS);
    const sequence = (values: number[]) => () => values.shift() ?? 0;
    assert.equal(flakyDelayMs(sequence([0.49])), 10_000);
    assert.equal(flakyDelayMs(sequence([0.5, 0])), 0);
    assert.equal(flakyDelayMs(sequence([0.9, 0.5])), 2_250);
    assert.equal(flakyDelayMs(sequence([0.99, 0.9999])), 4_500);
    let dropped = 0;
    for (let i = 0; i < 2000; i++) {
      const delay = flakyDelayMs(Math.random);
      assert.ok(delay === FLAKY_DROP_DELAY_MS || (delay >= 0 && delay <= FLAKY_MAX_DELAY_MS), String(delay));
      dropped += delay === FLAKY_DROP_DELAY_MS ? 1 : 0;
    }
    assert.ok(dropped > 800 && dropped < 1200, `about half dropped, got ${dropped}`);
  });

  it('server: a dropped request times out on the client and a write is then not applied; a fast one answers', async () => {
    const random = { values: [] as number[] };
    const delays: number[] = [];
    // Injected wait: the long delay waits for real only a little longer than the client timeout of this test
    const started = await startFakeCharger({
      port: 0, scenario: 'flaky', random: () => random.values.shift() ?? 0.9,
      wait: (ms) => {
        delays.push(ms);
        return new Promise((resolve) => setTimeout(resolve, ms === FLAKY_DROP_DELAY_MS ? 300 : 0));
      },
    });
    servers.push(started.server);
    const client = new LocalV2cClient({ host: `127.0.0.1:${started.port}`, allowWrites: true, timeoutMs: 100 });
    random.values.push(0.1);
    await assert.rejects(client.getRealTimeData(), (error: unknown) => error instanceof TimeoutError);
    random.values.push(0.6, 0);
    assert.equal((await client.getRealTimeData()).deviceId, 'FAKE_CHARGER_1');
    random.values.push(0.1);
    await assert.rejects(client.setPaused(true), (error: unknown) => error instanceof TimeoutError);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(started.charger.payload(Date.now()).Paused, 0, 'the client gave up: not applied');
    assert.deepEqual(delays, [FLAKY_DROP_DELAY_MS, 0, FLAKY_DROP_DELAY_MS]);
  });
});
