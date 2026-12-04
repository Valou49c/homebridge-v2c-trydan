import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ChargerPoller, LONG_OUTAGE_MS, MIN_STALE_AFTER_MS, realScheduler, staleAfterMs } from '../../src/polling/poller.js';
import type { PollerLogger, PollerOptions } from '../../src/polling/poller.js';
import { NetworkError, TimeoutError } from '../../src/v2c/errors.js';
import { parseRealTimeData } from '../../src/v2c/parseRealTimeData.js';
import type { RealTimeReading } from '../../src/v2c/types.js';
import { LOCAL_RESPONSES, fixtureBody } from '../fixtures/v2c/responses.js';
import type { LocalResponseFixture } from '../fixtures/v2c/responses.js';
import { FakeClock, ScriptedClient, flush } from '../helpers/scheduler.js';
import type { Step } from '../helpers/scheduler.js';

const INTERVAL = 10_000;

function reading(fixture: LocalResponseFixture, patch: Record<string, unknown> = {}): RealTimeReading {
  return parseRealTimeData({ ...(JSON.parse(fixtureBody(fixture)) as Record<string, unknown>), ...patch });
}

const WAITING = reading(LOCAL_RESPONSES.realtimeDisconnected);
const CONNECTED = reading(LOCAL_RESPONSES.realtimeConnected);
const CHARGING = reading(LOCAL_RESPONSES.realtimeCharging);
const OFFLINE = new NetworkError('ECONNREFUSED');

function setup(steps: Step[], onReading?: (reading: RealTimeReading) => void, alerts?: PollerOptions['alerts']) {
  const clock = new FakeClock();
  const client = new ScriptedClient(steps);
  const lines: { level: keyof PollerLogger; message: string }[] = [];
  const log: PollerLogger = {
    info: (message) => lines.push({ level: 'info', message }),
    warn: (message) => lines.push({ level: 'warn', message }),
    debug: (message) => lines.push({ level: 'debug', message }),
  };
  const readings: RealTimeReading[] = [];
  const poller = new ChargerPoller({
    name: 'Garage', host: '192.0.2.10', client, intervalMs: INTERVAL, log, scheduler: clock, now: () => clock.now,
    onReading: onReading ?? ((r) => readings.push(r)),
    alerts,
  });
  const at = (level: keyof PollerLogger) => lines.filter((line) => line.level === level).map((line) => line.message);
  return { clock, client, poller, lines, at, readings };
}

describe('ChargerPoller', () => {
  it('reads immediately, then at the configured interval', async () => {
    const { clock, client, poller, readings } = setup([WAITING]);
    poller.start();
    await clock.advance(0);
    assert.equal(client.calls, 1);
    await clock.advance(30_000);
    assert.equal(client.calls, 4);
    assert.equal(readings.length, 4);
    assert.deepEqual(clock.delays, [0, INTERVAL, INTERVAL, INTERVAL, INTERVAL]);
    poller.stop();
  });

  it('caches the last successful reading, stale after 90 s (max of 3 intervals and 90 s)', async () => {
    const { clock, poller } = setup([CHARGING, OFFLINE]);
    assert.equal(poller.isFresh(), false, 'nothing read yet');
    poller.start();
    await clock.advance(0);
    assert.equal(poller.isFresh(), true);
    assert.equal(poller.lastReading, CHARGING);
    await clock.advance(30_001);
    assert.equal(poller.isFresh(), true, 'more than 3 intervals but less than 90 s: still fresh');
    await clock.advance(90_000 - 30_001);
    assert.equal(poller.isFresh(), true, 'exactly 90 s: still fresh');
    await clock.advance(1);
    assert.equal(poller.isFresh(), false, 'more than 90 s: stale');
    assert.equal(poller.lastReading, CHARGING, 'the last reading is kept');
    poller.stop();
  });

  it('staleAfterMs: 90 s at least, 3 intervals beyond 30 s', () => {
    assert.equal(MIN_STALE_AFTER_MS, 90_000);
    assert.equal(staleAfterMs(5_000), 90_000);
    assert.equal(staleAfterMs(10_000), 90_000);
    assert.equal(staleAfterMs(30_000), 90_000);
    assert.equal(staleAfterMs(60_000), 180_000);
    assert.equal(staleAfterMs(300_000), 900_000);
  });

  for (const failures of [1, 2, 10]) {
    it(`no backoff: next attempt one interval after each of ${failures} failure(s), then normal`, async () => {
      const steps: Step[] = [WAITING, ...Array.from({ length: failures }, () => OFFLINE), WAITING];
      const { clock, client, poller } = setup(steps);
      poller.start();
      await clock.advance(0);
      await clock.advance((failures + 2) * INTERVAL);
      assert.deepEqual(clock.delays, [0, ...Array.from({ length: failures + 3 }, () => INTERVAL)]);
      assert.equal(client.calls, failures + 3);
      poller.stop();
    });
  }

  it('the next attempt is planned at the end of the previous one (no overlap), even for a slow failure', async () => {
    let fail: (error: Error) => void = () => undefined;
    const { clock, client, poller } = setup([WAITING, () => new Promise<RealTimeReading>((_resolve, reject) => {
      fail = reject;
    }), WAITING]);
    poller.start();
    await clock.advance(0);
    await clock.advance(INTERVAL);
    assert.equal(client.calls, 2);
    await clock.advance(60_000);
    assert.equal(client.calls, 2, 'no second request while the first is in flight');
    assert.equal(clock.pending, 0);
    fail(new TimeoutError(8000));
    await clock.advance(0);
    assert.equal(clock.pending, 1);
    await clock.advance(INTERVAL);
    assert.equal(client.calls, 3);
    poller.stop();
  });

  it('isolated failures: no warning, no "back online", one debug line each', async () => {
    // One read in two fails: the reading never gets older than 90 s
    const steps: Step[] = [WAITING];
    for (let i = 0; i < 20; i++) {
      steps.push(OFFLINE, OFFLINE, WAITING);
    }
    const { clock, poller, at } = setup(steps);
    poller.start();
    await clock.advance(0);
    await clock.advance(60 * INTERVAL);
    assert.deepEqual(at('warn'), []);
    assert.deepEqual(at('info'), ['Garage: charger online', 'Garage: charge state Waiting']);
    assert.equal(at('debug').filter((line) => line.includes('read failed (V2C_NETWORK ECONNREFUSED), next attempt in 10 s')).length, 40);
    assert.equal(poller.isFresh(), true);
    poller.stop();
  });

  it('warns once when the reading becomes stale (HomeKit "No Response"), "back online" only after that warning', async () => {
    const { clock, poller, at } = setup([WAITING, ...Array.from({ length: 20 }, () => OFFLINE), WAITING, WAITING]);
    poller.start();
    await clock.advance(0);
    // Failures at 10, 20, ..., 90 s: the reading (0 s) is 90 s old at most, still fresh
    await clock.advance(9 * INTERVAL);
    assert.deepEqual(at('warn'), []);
    // Failure at 100 s: stale
    await clock.advance(INTERVAL);
    assert.deepEqual(at('warn'), ['Garage: charger unreachable, now offline (V2C_NETWORK ECONNREFUSED)']);
    await clock.advance(10 * INTERVAL);
    assert.equal(at('warn').length, 1, 'one warning per outage');
    await clock.advance(INTERVAL);
    assert.deepEqual(at('info'), ['Garage: charger online', 'Garage: charge state Waiting', 'Garage: charger back online']);
    await clock.advance(INTERVAL);
    assert.equal(at('info').length, 3);
    poller.stop();
  });

  it('a second outage after a return gives a second warning and a second "back online"', async () => {
    const outage = Array.from({ length: 12 }, () => OFFLINE);
    const { clock, poller, at } = setup([WAITING, ...outage, WAITING, ...outage, WAITING]);
    poller.start();
    await clock.advance(0);
    await clock.advance(30 * INTERVAL);
    assert.equal(at('warn').filter((line) => line.includes('now offline')).length, 2);
    assert.equal(at('info').filter((line) => line === 'Garage: charger back online').length, 2);
    poller.stop();
  });

  it('unreachable at startup: one info line, then silence; "charger online" (not "back online") when it answers', async () => {
    const { clock, poller, at } = setup([...Array.from({ length: 15 }, () => new TimeoutError(8000)), CONNECTED]);
    poller.start();
    await clock.advance(0);
    await clock.advance(15 * INTERVAL);
    assert.deepEqual(at('info'), [
      'Garage: charger not reachable yet (V2C_TIMEOUT after 8000 ms), retrying',
      'Garage: charger online',
      'Garage: charge state Connected',
    ]);
    assert.deepEqual(at('warn'), []);
    poller.stop();
  });

  it('logs charge state changes only', async () => {
    const { clock, poller, at } = setup([WAITING, WAITING, CONNECTED, CONNECTED, CHARGING]);
    poller.start();
    await clock.advance(0);
    await clock.advance(40_000);
    assert.deepEqual(at('info').filter((line) => line.includes('charge state')), [
      'Garage: charge state Waiting', 'Garage: charge state Waiting -> Connected', 'Garage: charge state Connected -> Charging',
    ]);
    poller.stop();
  });

  it('parse warnings are logged once per field, without the value', async () => {
    const odd = reading(LOCAL_RESPONSES.realtimeDisconnected, { Locked: 7777777, Paused: -1 });
    const oddAgain = reading(LOCAL_RESPONSES.realtimeDisconnected, { Locked: 8888888 });
    const { clock, poller, at } = setup([odd, oddAgain, odd]);
    poller.start();
    await clock.advance(0);
    await clock.advance(20_000);
    assert.deepEqual(at('warn'), [
      'Garage: unexpected value for field Paused (UNEXPECTED_VALUE); it is ignored',
      'Garage: unexpected value for field Locked (UNEXPECTED_VALUE); it is ignored',
    ]);
    assert.ok(!at('warn').join().includes('7777777'));
    poller.stop();
  });

  it('host only at debug level, never the charger ID', async () => {
    const { clock, poller, lines } = setup([CHARGING, OFFLINE, CHARGING]);
    poller.start();
    await clock.advance(0);
    await clock.advance(30_000);
    for (const line of lines) {
      if (line.level !== 'debug') {
        assert.ok(!line.message.includes('192.0.2.10'), line.message);
      }
      assert.ok(!line.message.includes(String(CHARGING.deviceId)), line.message);
    }
    poller.stop();
  });

  it('stops cleanly: no timer left, a late response is ignored', async () => {
    let release: (value: RealTimeReading) => void = () => undefined;
    const { clock, client, poller, readings } = setup([() => new Promise<RealTimeReading>((resolve) => {
      release = resolve;
    })]);
    poller.start();
    await clock.advance(0);
    assert.equal(client.calls, 1);
    poller.stop();
    release(WAITING);
    await flush();
    assert.equal(readings.length, 0);
    assert.equal(clock.pending, 0);
    await clock.advance(600_000);
    assert.equal(client.calls, 1);
    assert.equal(poller.running, false);
  });

  it('an exception in onReading is logged and polling continues', async () => {
    const { clock, client, poller, at } = setup([WAITING], () => {
      throw new RangeError('boom');
    });
    poller.start();
    await clock.advance(0);
    await clock.advance(10_000);
    assert.equal(client.calls, 2);
    const expected = 'Garage: error while updating HomeKit (unexpected RangeError)';
    assert.deepEqual(at('warn'), [expected, expected]);
    poller.stop();
  });

  it('a non-Error rejection is handled (no unhandled promise)', async () => {
    const { clock, poller, at } = setup([() => Promise.reject('weird'), WAITING]);
    poller.start();
    await clock.advance(0);
    assert.deepEqual(at('info'), ['Garage: charger not reachable yet (unexpected error), retrying']);
    poller.stop();
  });

  it('real scheduler timers are unref\'d (never keep Homebridge alive)', () => {
    const handle = realScheduler.setTimeout(() => undefined, 60_000) as NodeJS.Timeout;
    assert.equal(handle.hasRef(), false);
    realScheduler.clearTimeout(handle);
  });
});

describe('ChargerPoller and writes', () => {
  it('a reading whose request started before a write is discarded, the next one is applied', async () => {
    let release: (value: RealTimeReading) => void = () => undefined;
    const paused = reading(LOCAL_RESPONSES.realtimeConnected, { Paused: 1 });
    const { clock, poller, readings, at } = setup([
      CONNECTED,
      () => new Promise<RealTimeReading>((resolve) => {
        release = resolve;
      }),
      paused,
    ]);
    poller.start();
    await clock.advance(0);
    await clock.advance(10_000);
    // The second poll is in flight: a write happens now, then the old answer arrives
    poller.discardReadsStartedBefore(clock.now);
    poller.accept(paused);
    release(CONNECTED);
    await flush();
    assert.equal(poller.lastReading, paused, 'the confirmed state is not overwritten');
    assert.equal(readings.at(-1), paused);
    assert.ok(at('debug').some((line) => line.includes('reading discarded')));
    await clock.advance(10_000);
    assert.equal(readings.at(-1), paused, 'a poll started after the write is applied');
    assert.equal(readings.length, 3, 'first poll, accepted confirmation, poll after the write (the discarded one is not applied)');
    poller.stop();
  });

  it('accept() refreshes the cache and marks the charger online', async () => {
    const { clock, poller, readings } = setup([OFFLINE]);
    poller.start();
    await clock.advance(0);
    assert.equal(poller.online, false);
    assert.equal(poller.isFresh(), false);
    poller.accept(CHARGING);
    assert.equal(poller.online, true);
    assert.equal(poller.isFresh(), true);
    assert.deepEqual(readings, [CHARGING]);
    poller.stop();
  });
});

describe('ChargerPoller pause/resume log', () => {
  const charging = (paused: number) => reading(LOCAL_RESPONSES.realtimeCharging, { Paused: paused });

  it('logs "charge paused" and "charge resumed" on transitions only, not at the first reading', async () => {
    const { clock, poller, at } = setup([charging(0), charging(0), charging(1), charging(1), charging(0), charging(0)]);
    poller.start();
    await clock.advance(0);
    await clock.advance(50_000);
    assert.deepEqual(at('info').filter((line) => line.includes('charge paused') || line.includes('charge resumed')), [
      'Garage: charge paused (not requested by HomeKit or Matter)', 'Garage: charge resumed (not requested by HomeKit or Matter)',
    ]);
    poller.stop();
  });

  it('already paused at the first reading: no line', async () => {
    const { clock, poller, at } = setup([charging(1), charging(1)]);
    poller.start();
    await clock.advance(0);
    await clock.advance(10_000);
    assert.ok(!at('info').some((line) => line.includes('paused') || line.includes('resumed')));
    poller.stop();
  });

  it('an unexpected Paused value neither logs nor resets the last known value', async () => {
    const { clock, poller, at } = setup([charging(0), charging(7), charging(0), charging(1)]);
    poller.start();
    await clock.advance(0);
    await clock.advance(30_000);
    const transitions = at('info').filter((line) => line.includes('charge paused') || line.includes('charge resumed'));
    assert.deepEqual(transitions, ['Garage: charge paused (not requested by HomeKit or Matter)']);
    poller.stop();
  });

  it('a write confirmation accepted into the cache logs the transition once', async () => {
    const { clock, poller, at } = setup([charging(0), charging(1)]);
    poller.start();
    await clock.advance(0);
    poller.accept(charging(1));
    await clock.advance(10_000);
    assert.deepEqual(at('info').filter((line) => line.includes('charge paused')), ['Garage: charge paused (confirmed HomeKit command)']);
    poller.stop();
  });
});

describe('ChargerPoller: long outage warning', () => {
  const LONG = 'Garage: no answer for 30 min at the configured address; check that the charger is powered and that its address '
    + 'has not changed (reserve it in your router)';
  const longLines = (lines: string[]) => lines.filter((line) => line.includes('no answer for'));
  const failures = (count: number) => Array.from({ length: count }, () => OFFLINE);

  it('nothing under 30 min; one line at the first failure after 30 min, then none even after 2 h; never the address', async () => {
    const { clock, poller, at } = setup([WAITING, ...failures(800), WAITING]);
    poller.start();
    await clock.advance(0);
    await clock.advance(LONG_OUTAGE_MS - 60_000);
    assert.deepEqual(longLines(at('warn')), [], 'under 30 min');
    await clock.advance(5 * 60_000 + 60_000);
    assert.deepEqual(longLines(at('warn')), [LONG], 'first failure after 30 min');
    await clock.advance(90 * 60_000);
    assert.deepEqual(longLines(at('warn')), [LONG], 'one line per outage');
    assert.ok(!at('warn').some((line) => line.includes('192.0.2')), 'no address');
    assert.equal(LONG_OUTAGE_MS, 30 * 60_000);
    poller.stop();
  });

  it('a new outage after a return gives a new line; a short outage gives none', async () => {
    const { clock, poller, at } = setup([WAITING, ...failures(200), WAITING, OFFLINE, WAITING, ...failures(200), WAITING]);
    poller.start();
    await clock.advance(0);
    await clock.advance(60 * 60_000);
    assert.deepEqual(longLines(at('warn')), [LONG]);
    await clock.advance(5 * 60 * 60_000);
    assert.deepEqual(longLines(at('warn')), [LONG, LONG], 'second long outage: a second line; the short one in between: none');
    // After each warned outage only: the single failure in between is not an outage
    assert.equal(at('info').filter((line) => line === 'Garage: charger back online').length, 2);
    poller.stop();
  });

  it('unreachable since startup: the line comes after 30 min too', async () => {
    const { clock, poller, at } = setup(failures(400));
    poller.start();
    await clock.advance(0);
    await clock.advance(LONG_OUTAGE_MS + 5 * 60_000);
    assert.deepEqual(longLines(at('warn')), [LONG]);
    assert.ok(at('info')[0]?.startsWith('Garage: charger not reachable yet'));
    poller.stop();
  });
});


describe('ChargerPoller alerts', () => {
  const ALERTS = { clampUsed: true, control: true, scheduleShown: false };

  it('charge states 4, 5 and 6 are logged at warn when they appear, the return at info, once each', async () => {
    const steps = [CONNECTED, reading(LOCAL_RESPONSES.realtimeConnected, { ChargeState: 6 }), reading(LOCAL_RESPONSES.realtimeConnected, { ChargeState: 6 }),
      CONNECTED, reading(LOCAL_RESPONSES.realtimeConnected, { ChargeState: 4 }), reading(LOCAL_RESPONSES.realtimeConnected, { ChargeState: 5 }), CONNECTED];
    const { clock, poller, at } = setup(steps);
    poller.start();
    await clock.advance(0);
    await clock.advance(60_000);
    assert.deepEqual(at('warn'), [
      'Garage: charge state Connected -> VentilationRequired (code 6, ventilation required)',
      'Garage: charge state Connected -> Fault (code 4, system fail or leak detected)',
      'Garage: charge state Fault -> Error (code 5, CP state E or ground fail)',
    ]);
    assert.deepEqual(at('info').filter((line) => line.includes('charge state')), [
      'Garage: charge state Connected', 'Garage: charge state VentilationRequired -> Connected', 'Garage: charge state Error -> Connected',
    ]);
    poller.stop();
  });

  it('a fault state at the first reading is warned', async () => {
    const { clock, poller, at } = setup([reading(LOCAL_RESPONSES.realtimeConnected, { ChargeState: 6 })]);
    poller.start();
    await clock.advance(0);
    assert.deepEqual(at('warn'), ['Garage: charge state VentilationRequired (code 6, ventilation required)']);
    poller.stop();
  });

  it('clamp error and disabled charger: transitions only, prefixed with the name, never the address', async () => {
    const faulty = reading(LOCAL_RESPONSES.realtimeConnected, { SlaveError: 7, Locked: 1 });
    const steps = [CONNECTED, faulty, faulty, faulty, CONNECTED];
    const { clock, poller, at, lines } = setup(steps, undefined, ALERTS);
    poller.start();
    await clock.advance(0);
    await clock.advance(50_000);
    assert.deepEqual(at('warn'), [
      'Garage: clamp meter error 07 (Slave not found); the house power is not shown',
      'Garage: charger disabled (Locked); pause and resume commands are refused',
    ]);
    assert.deepEqual(at('info').filter((line) => line.includes('clamp') || line.includes('enabled')), [
      'Garage: clamp meter back to normal (SlaveError 00)', 'Garage: charger enabled again',
    ]);
    assert.ok(lines.filter((line) => line.level !== 'debug').every((line) => !line.message.includes('192.0.2.10')));
    poller.stop();
  });

  it('without the alerts option (no enableHousePower): the clamp error stays at debug', async () => {
    const { clock, poller, at } = setup([CONNECTED, reading(LOCAL_RESPONSES.realtimeConnected, { SlaveError: 7 })]);
    poller.start();
    await clock.advance(0);
    await clock.advance(10_000);
    assert.deepEqual(at('warn'), []);
    assert.ok(at('debug').includes('Garage: clamp meter error 07 (Slave not found)'));
    poller.stop();
  });
});
