import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ControlRefusedError, MIN_WRITE_INTERVAL_MS, CommandController } from '../../src/control/commandController.js';
import type { CommandDisplay, CommandKind, CommandSource, OutletDisplay, PollerView } from '../../src/control/commandController.js';
import type { PollerLogger } from '../../src/polling/poller.js';
import { NetworkError } from '../../src/v2c/errors.js';
import type { RealTimeReading } from '../../src/v2c/types.js';
import { FakeCharger, FakeClock } from '../helpers/scheduler.js';

class FakePoller implements PollerView {
  online: boolean | undefined = true;
  fresh = true;
  lastReading: RealTimeReading | undefined;
  readonly discards: number[] = [];
  readonly accepted: RealTimeReading[] = [];

  isFresh(): boolean {
    return this.fresh;
  }

  discardReadsStartedBefore(time: number): void {
    this.discards.push(time);
  }

  accept(reading: RealTimeReading): void {
    this.accepted.push(reading);
    this.lastReading = reading;
  }
}

function setup(commands?: CommandKind[]) {
  const clock = new FakeClock();
  clock.now = 1_000_000;
  const charger = new FakeCharger();
  const poller = new FakePoller();
  poller.lastReading = charger.reading();
  const lines: { level: string; message: string }[] = [];
  const log: PollerLogger = {
    info: (message) => lines.push({ level: 'info', message }),
    warn: (message) => lines.push({ level: 'warn', message }),
    debug: (message) => lines.push({ level: 'debug', message }),
  };
  const display = { events: [] as string[] } as OutletDisplay & { events: string[] };
  display.holdOutletOn = (on) => display.events.push(`hold ${on}`);
  display.releaseOutletOn = (push) => display.events.push(`release ${push}`);
  const tile = { events: [] as string[] } as CommandDisplay & { events: string[] };
  tile.hold = (on) => tile.events.push(`hold ${on}`);
  tile.release = (push) => tile.events.push(`release ${push}`);
  const controller = new CommandController({
    name: 'Garage', host: '192.0.2.10', client: charger, poller, log, now: () => clock.now,
    ...(commands === undefined ? {} : { commands: new Set(commands) }),
    sleep: (ms) => new Promise<void>((resolve) => {
      clock.setTimeout(resolve, ms);
    }),
  });
  const at = (level: string) => lines.filter((line) => line.level === level).map((line) => line.message);
  return { clock, charger, poller, display, tile, controller, at, lines };
}

async function refused(promise: Promise<unknown>, reason: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof ControlRefusedError && error.reason === reason);
}

describe('CommandController: commands', () => {
  it('pause confirmed at the first read-back: one write, cache and HomeKit updated', async () => {
    const { clock, charger, poller, display, controller, at } = setup();
    await controller.requestOn(false, display);
    assert.deepEqual(charger.writes, [true]);
    assert.deepEqual(poller.discards, [clock.now], 'reads started before the write are discarded');
    await controller.whenIdle();
    assert.equal(charger.freshReads, 1);
    assert.equal(poller.accepted.length, 1);
    assert.equal(poller.accepted[0]?.state.paused, true);
    assert.deepEqual(display.events, ['hold false', 'release false']);
    assert.deepEqual(at('info'), ['Garage: pause requested by HomeKit', 'Garage: pause confirmed']);
    assert.deepEqual(at('warn'), []);
    assert.equal(controller.busy, false);
  });

  it('resume confirmed at the third read-back (2 s apart)', async () => {
    const { clock, charger, poller, display, controller, at } = setup();
    charger.paused = 1;
    poller.lastReading = charger.reading();
    charger.applyAfterReads = 2;
    await controller.requestOn(true, display);
    assert.equal(controller.busy, true, 'verification in progress');
    await clock.advance(4000);
    await controller.whenIdle();
    assert.equal(charger.freshReads, 3);
    assert.deepEqual(clock.delays, [2000, 2000]);
    assert.equal(poller.lastReading?.state.paused, false);
    assert.deepEqual(at('info'), ['Garage: resume requested by HomeKit', 'Garage: resume confirmed']);
  });

  it('not confirmed after 4 reads: HomeKit gets the value really read, a warning, no retry', async () => {
    const { clock, charger, poller, display, controller, at } = setup();
    charger.ignoreWrites = true;
    await controller.requestOn(false, display);
    await clock.advance(6000);
    await controller.whenIdle();
    assert.equal(charger.freshReads, 4);
    assert.equal(poller.lastReading?.state.paused, false, 'the real value is shown');
    assert.deepEqual(display.events, ['hold false', 'release false']);
    assert.deepEqual(at('warn'), ['Garage: pause not confirmed after 4 read(s) (charge is not paused); not retried']);
    await clock.advance(600_000);
    assert.deepEqual(charger.writes, [true], 'never retried');
  });

  it('read-back impossible: cached value shown again, warning', async () => {
    const { clock, charger, display, controller, at } = setup();
    charger.ignoreWrites = true;
    charger.offline = true; // reads fail; the write itself is answered
    await controller.requestOn(false, display);
    await clock.advance(6000);
    await controller.whenIdle();
    assert.deepEqual(display.events, ['hold false', 'release true']);
    assert.match(at('warn')[0] ?? '', /pause not confirmed: the charger could not be read back .*; not retried/);
  });

  it('write failure: refused (WRITE_FAILED), cached value shown again, no read-back, no retry', async () => {
    const { clock, charger, display, controller, at } = setup();
    charger.writeError = new NetworkError('EHOSTUNREACH');
    await refused(controller.requestOn(false, display), 'WRITE_FAILED');
    assert.deepEqual(display.events, ['hold false', 'release true']);
    assert.equal(charger.freshReads, 0);
    assert.deepEqual(at('warn'), ['Garage: pause failed (V2C_NETWORK EHOSTUNREACH); not retried']);
    await clock.advance(600_000);
    assert.equal(charger.writes.length, 1);
    assert.equal(controller.busy, false);
  });

  it('same value as the cache: nothing sent', async () => {
    const { charger, display, controller, at } = setup();
    await controller.requestOn(true, display); // not paused already
    assert.deepEqual(charger.writes, []);
    assert.deepEqual(display.events, []);
    assert.deepEqual(at('info'), ['Garage: resume requested by HomeKit: already resumed, nothing sent']);
  });
});

describe('CommandController: refusals', () => {
  it('offline: no fresh reading and the last read failed', async () => {
    const { charger, poller, display, controller, at } = setup();
    poller.online = false;
    poller.fresh = false;
    await refused(controller.requestOn(false, display), 'OFFLINE');
    assert.deepEqual(charger.writes, []);
    assert.deepEqual(at('warn'), ['Garage: pause requested by HomeKit refused (charger offline)']);
  });

  it('the last read failed but the reading is still fresh: accepted and written (ADR 0005)', async () => {
    const { charger, poller, display, controller, at } = setup();
    poller.online = false;
    await controller.requestOn(false, display);
    await controller.whenIdle();
    assert.deepEqual(charger.writes, [true]);
    assert.ok(at('info').includes('Garage: pause requested by HomeKit'));
    assert.deepEqual(at('warn'), []);
  });

  it('never read yet (online undefined, no reading): stale', async () => {
    const { charger, poller, display, controller } = setup();
    poller.online = undefined;
    poller.fresh = false;
    poller.lastReading = undefined;
    await refused(controller.requestOn(false, display), 'STALE');
    assert.deepEqual(charger.writes, []);
  });

  it('stale cache, last read successful (its reading discarded): stale', async () => {
    const { charger, poller, display, controller, at } = setup();
    poller.fresh = false;
    await refused(controller.requestOn(false, display), 'STALE');
    assert.deepEqual(charger.writes, []);
    assert.deepEqual(at('warn'), ['Garage: pause requested by HomeKit refused (no recent reading)']);
  });

  it('same value as a cache read before a failed read: written anyway (idempotent), not "nothing sent"', async () => {
    const { charger, poller, display, controller, at } = setup();
    poller.online = false;
    await controller.requestOn(true, display); // cache: not paused
    await controller.whenIdle();
    assert.deepEqual(charger.writes, [false], 'Paused=0 sent although the cache says resumed');
    assert.ok(!at('info').some((line) => line.includes('nothing sent')));
  });

  it('charger disabled (Locked 1): pause and resume refused (DISABLED), nothing sent, even the value already cached', async () => {
    const { charger, poller, display, controller, at } = setup();
    const disabled = (paused: boolean): RealTimeReading => {
      const reading = charger.reading();
      return { ...reading, state: { ...reading.state, disabled: true, paused } };
    };
    poller.lastReading = disabled(false);
    await refused(controller.requestOn(false, display), 'DISABLED');
    await refused(controller.requestOn(true, display), 'DISABLED');
    poller.lastReading = disabled(true);
    await refused(controller.requestOn(true, display), 'DISABLED');
    assert.deepEqual(charger.writes, []);
    assert.deepEqual(display.events, []);
    assert.deepEqual(at('warn'), [
      'Garage: pause requested by HomeKit refused (charger disabled)',
      'Garage: resume requested by HomeKit refused (charger disabled)',
      'Garage: resume requested by HomeKit refused (charger disabled)',
    ]);
    // Enabled again (Locked 0), or Locked unexpected (undefined): allowed as before
    for (const value of [false, undefined]) {
      const reading = charger.reading();
      poller.lastReading = { ...reading, state: { ...reading.state, disabled: value } };
      assert.notEqual(poller.lastReading.state.paused, true);
    }
    await controller.requestOn(false, display);
    assert.deepEqual(charger.writes, [true]);
    await controller.whenIdle();
  });

  it('a command during the write or its verification', async () => {
    const { clock, charger, display, controller, at } = setup();
    charger.applyAfterReads = 2;
    await controller.requestOn(false, display);
    await refused(controller.requestOn(true, display), 'BUSY');
    assert.ok(at('warn').includes('Garage: resume requested by HomeKit refused (a previous command is still being applied)'));
    await clock.advance(4000);
    await controller.whenIdle();
    assert.deepEqual(charger.writes, [true]);
  });

  it(`less than ${MIN_WRITE_INTERVAL_MS / 1000} s after the previous write`, async () => {
    const { clock, charger, display, controller } = setup();
    await controller.requestOn(false, display);
    await controller.whenIdle();
    await clock.advance(4999);
    await refused(controller.requestOn(true, display), 'RATE_LIMITED');
    await clock.advance(1);
    await controller.requestOn(true, display);
    assert.deepEqual(charger.writes, [true, false]);
  });

  it('last read failed, reading fresh: BUSY, RATE_LIMITED and the confirmed cache still apply', async () => {
    const { clock, charger, poller, display, controller } = setup();
    poller.online = false;
    charger.applyAfterReads = 2;
    await controller.requestOn(false, display);
    await refused(controller.requestOn(true, display), 'BUSY');
    await clock.advance(4000);
    await controller.whenIdle();
    await clock.advance(MIN_WRITE_INTERVAL_MS - 4001);
    await refused(controller.requestOn(true, display), 'RATE_LIMITED');
    assert.deepEqual(charger.writes, [true]);
  });
});

describe('CommandController: duplicate HomeKit sets', () => {
  it('3 identical sets within 1 s: 1 write, 0 refusal', async () => {
    const { clock, charger, display, controller, at } = setup();
    charger.applyAfterReads = 2; // verification lasts about 4 s
    await controller.requestOn(false, display);
    await clock.advance(400);
    await controller.requestOn(false, display);
    await clock.advance(600);
    await controller.requestOn(false, display);
    await clock.advance(4000);
    await controller.whenIdle();
    assert.deepEqual(charger.writes, [true]);
    assert.deepEqual(at('warn'), []);
    assert.equal(at('debug').filter((line) => line.includes('again while it is being applied: accepted, nothing sent')).length, 2);
    assert.deepEqual(at('info'), ['Garage: pause requested by HomeKit', 'Garage: pause confirmed']);
  });

  it('a duplicate during the write itself (before its answer) is accepted without a second write', async () => {
    const { charger, display, controller } = setup();
    const first = controller.requestOn(false, display);
    await controller.requestOn(false, display);
    await first;
    await controller.whenIdle();
    assert.deepEqual(charger.writes, [true]);
  });

  it('the opposite value during the verification is still refused', async () => {
    const { clock, charger, display, controller, at } = setup();
    charger.applyAfterReads = 2;
    await controller.requestOn(false, display);
    await refused(controller.requestOn(true, display), 'BUSY');
    assert.ok(at('warn').includes('Garage: resume requested by HomeKit refused (a previous command is still being applied)'));
    await clock.advance(4000);
    await controller.whenIdle();
    assert.deepEqual(charger.writes, [true]);
  });

  it('a late duplicate (< 5 s, after the confirmation) is a debug-only duplicate; later it is an info "nothing sent"', async () => {
    const { clock, charger, display, controller, at } = setup();
    await controller.requestOn(false, display);
    await controller.whenIdle();
    await clock.advance(1000);
    await controller.requestOn(false, display);
    assert.deepEqual(charger.writes, [true]);
    assert.deepEqual(at('warn'), []);
    assert.deepEqual(at('info'), ['Garage: pause requested by HomeKit', 'Garage: pause confirmed']);
    await clock.advance(5000);
    await controller.requestOn(false, display);
    assert.deepEqual(at('info').at(-1), 'Garage: pause requested by HomeKit: already paused, nothing sent');
    assert.deepEqual(charger.writes, [true]);
  });

  it('the 5 s rule is unchanged for a real new command', async () => {
    const { clock, display, controller } = setup();
    await controller.requestOn(false, display);
    await controller.whenIdle();
    await clock.advance(3000);
    await refused(controller.requestOn(true, display), 'RATE_LIMITED');
  });
});

describe('CommandController: symmetric logs for pause and resume', () => {
  it('pause and resume produce the same info lines, verb aside', async () => {
    const pause = setup();
    await pause.controller.requestOn(false, pause.display);
    await pause.controller.whenIdle();
    const resume = setup();
    resume.charger.paused = 1;
    resume.poller.lastReading = resume.charger.reading();
    await resume.controller.requestOn(true, resume.display);
    await resume.controller.whenIdle();
    assert.deepEqual(pause.at('info'), ['Garage: pause requested by HomeKit', 'Garage: pause confirmed']);
    assert.deepEqual(resume.at('info'), ['Garage: resume requested by HomeKit', 'Garage: resume confirmed']);
    assert.deepEqual(resume.at('info').map((line) => line.replace('resume', 'pause')), pause.at('info'));
  });

  it('not confirmed: same shape for both verbs', async () => {
    for (const on of [false, true]) {
      const t = setup();
      if (on) {
        t.charger.paused = 1;
        t.poller.lastReading = t.charger.reading();
      }
      t.charger.ignoreWrites = true;
      await t.controller.requestOn(on, t.display);
      await t.clock.advance(6000);
      await t.controller.whenIdle();
      const verb = on ? 'resume' : 'pause';
      assert.deepEqual(t.at('info'), [`Garage: ${verb} requested by HomeKit`]);
      assert.equal(t.at('warn').length, 1);
      assert.match(t.at('warn')[0] ?? '', new RegExp(`^Garage: ${verb} not confirmed after 4 read\\(s\\)`));
    }
  });

  it('nothing to send: one info line for both verbs', async () => {
    const pause = setup();
    pause.charger.paused = 1;
    pause.poller.lastReading = pause.charger.reading();
    await pause.controller.requestOn(false, pause.display);
    assert.deepEqual(pause.at('info'), ['Garage: pause requested by HomeKit: already paused, nothing sent']);
    const resume = setup();
    await resume.controller.requestOn(true, resume.display);
    assert.deepEqual(resume.at('info'), ['Garage: resume requested by HomeKit: already resumed, nothing sent']);
  });

  it('every HomeKit set is traced at debug level on entry', async () => {
    const { display, controller, at } = setup();
    await controller.requestOn(true, display);
    assert.ok(at('debug').includes('Garage: HomeKit set "Charging allowed" to on (cached: not paused)'));
  });
});

const LOCK: CommandSource = { origin: 'HomeKit', control: 'Charger lock' };
const NOW: CommandSource = { origin: 'HomeKit', control: 'Charge now' };
const ALL: CommandKind[] = ['pause', 'lock', 'chargeNow'];

describe('CommandController: lock and Charge now (ADR 0004)', () => {
  it('lock confirmed: one Locked=1 write, read-back, cache and tile updated; unlock the same with Locked=0', async () => {
    const { clock, charger, poller, tile, controller, at } = setup(['lock']);
    await controller.requestLock(true, tile, LOCK);
    await controller.whenIdle();
    assert.deepEqual(charger.sent, ['Locked=1']);
    assert.equal(poller.lastReading?.state.disabled, true);
    assert.deepEqual(tile.events, ['hold true', 'release false']);
    assert.deepEqual(at('info'), ['Garage: lock requested by HomeKit', 'Garage: lock confirmed']);
    await clock.advance(MIN_WRITE_INTERVAL_MS);
    await controller.requestLock(false, tile, LOCK);
    await controller.whenIdle();
    assert.deepEqual(charger.sent, ['Locked=1', 'Locked=0']);
    assert.equal(poller.lastReading?.state.disabled, false);
  });

  it('Charge now on = Timer 0, off = Timer 1; never a Paused write', async () => {
    const { clock, charger, poller, tile, controller, at } = setup(['chargeNow']);
    await controller.requestChargeNow(true, tile, NOW);
    await controller.whenIdle();
    assert.deepEqual(charger.sent, ['Timer=0']);
    assert.equal(poller.lastReading?.state.timerEnabled, false);
    assert.deepEqual(tile.events, ['hold true', 'release false']);
    assert.deepEqual(at('info'), ['Garage: Charge now on requested by HomeKit', 'Garage: Charge now on confirmed']);
    await clock.advance(MIN_WRITE_INTERVAL_MS);
    await controller.requestChargeNow(false, tile, NOW);
    await controller.whenIdle();
    assert.deepEqual(charger.sent, ['Timer=0', 'Timer=1']);
    assert.deepEqual(charger.writes, [], 'Paused never written');
  });

  it('pause and resume never write Timer or Locked', async () => {
    const { clock, charger, display, controller } = setup(ALL);
    await controller.requestOn(false, display);
    await controller.whenIdle();
    await clock.advance(MIN_WRITE_INTERVAL_MS);
    await controller.requestOn(true, display);
    await controller.whenIdle();
    assert.deepEqual(charger.sent, ['Paused=1', 'Paused=0']);
  });

  it('a command not enabled is refused (NOT_ENABLED), nothing sent', async () => {
    const { charger, display, tile, controller, at } = setup(['pause']);
    await refused(controller.requestLock(true, tile, LOCK), 'NOT_ENABLED');
    await refused(controller.requestChargeNow(true, tile, NOW), 'NOT_ENABLED');
    const only = setup(['lock']);
    await refused(only.controller.requestOn(false, display), 'NOT_ENABLED');
    assert.deepEqual([...charger.sent, ...only.charger.sent], []);
    assert.deepEqual(tile.events, []);
    assert.match(at('warn')[0] ?? '', /lock requested by HomeKit refused \(command not enabled\)/);
    assert.equal(controller.enabled('pause'), true);
    assert.equal(controller.enabled('lock'), false);
  });

  it('the default is pause only (enableControl)', async () => {
    const { tile, controller } = setup();
    assert.deepEqual(ALL.map((kind) => controller.enabled(kind)), [true, false, false]);
    await refused(controller.requestLock(true, tile, LOCK), 'NOT_ENABLED');
  });

  it('same value as the cache: nothing sent', async () => {
    const { charger, tile, controller, at } = setup(ALL);
    await controller.requestLock(false, tile, LOCK); // Locked 0 already
    await controller.requestChargeNow(false, tile, NOW); // Timer 1 already
    assert.deepEqual(charger.sent, []);
    assert.deepEqual(tile.events, []);
    assert.deepEqual(at('info'), [
      'Garage: unlock requested by HomeKit: already unlocked, nothing sent',
      'Garage: Charge now off requested by HomeKit: already waiting for the schedule, nothing sent',
    ]);
  });

  it('last read failed, reading still fresh: lock and Charge now are written, even when the cache already has the value', async () => {
    const accepted = setup(ALL);
    accepted.poller.online = false;
    // Charge now first: once locked, Charge now is refused (DISABLED)
    await accepted.controller.requestChargeNow(true, accepted.tile, NOW);
    await accepted.controller.whenIdle();
    await accepted.clock.advance(MIN_WRITE_INTERVAL_MS);
    await accepted.controller.requestLock(true, accepted.tile, LOCK);
    await accepted.controller.whenIdle();
    assert.deepEqual(accepted.charger.sent, ['Timer=0', 'Locked=1']);

    const same = setup(ALL);
    same.poller.online = false;
    await same.controller.requestLock(false, same.tile, LOCK); // cache: unlocked
    await same.controller.whenIdle();
    await same.clock.advance(MIN_WRITE_INTERVAL_MS);
    await same.controller.requestChargeNow(false, same.tile, NOW); // cache: Timer 1
    await same.controller.whenIdle();
    assert.deepEqual(same.charger.sent, ['Locked=0', 'Timer=1']);
    assert.ok(!same.at('info').some((line) => line.includes('nothing sent')));

    const disabled = setup(ALL);
    disabled.poller.online = false;
    disabled.charger.locked = 1;
    disabled.poller.lastReading = disabled.charger.reading();
    await refused(disabled.controller.requestChargeNow(true, disabled.tile, NOW), 'DISABLED');
    assert.deepEqual(disabled.charger.sent, []);
  });

  it('refusals: offline, stale, rate limited (the 5 s rule is shared by every keyword)', async () => {
    for (const request of ['lock', 'chargeNow'] as const) {
      const offline = setup(ALL);
      offline.poller.online = false;
      offline.poller.fresh = false;
      const ask = (s: ReturnType<typeof setup>) => (request === 'lock' ? s.controller.requestLock(true, s.tile, LOCK)
        : s.controller.requestChargeNow(true, s.tile, NOW));
      await refused(ask(offline), 'OFFLINE');
      const stale = setup(ALL);
      stale.poller.fresh = false;
      await refused(ask(stale), 'STALE');
      const rated = setup(ALL);
      await rated.controller.requestOn(false, rated.display);
      await rated.controller.whenIdle();
      await rated.clock.advance(MIN_WRITE_INTERVAL_MS - 1);
      await refused(ask(rated), 'RATE_LIMITED');
      await rated.clock.advance(1);
      await ask(rated);
      await rated.controller.whenIdle();
      assert.deepEqual(rated.charger.sent, ['Paused=1', request === 'lock' ? 'Locked=1' : 'Timer=0']);
      assert.deepEqual([...offline.charger.sent, ...stale.charger.sent], []);
    }
  });

  it('one command at a time per charger, whatever the keyword (BUSY)', async () => {
    const { clock, charger, display, tile, controller } = setup(ALL);
    charger.applyAfterReads = 2;
    await controller.requestLock(true, tile, LOCK);
    assert.equal(controller.busy, true);
    await refused(controller.requestOn(false, display), 'BUSY');
    await refused(controller.requestChargeNow(true, tile, NOW), 'BUSY');
    // The same lock request again while it is applied: accepted, nothing sent
    await controller.requestLock(true, tile, LOCK);
    await clock.advance(4000);
    await controller.whenIdle();
    assert.deepEqual(charger.sent, ['Locked=1']);
  });

  it('charger disabled (Locked 1): Charge now refused (DISABLED); unlock allowed; no refusal tied to Paused', async () => {
    const { charger, poller, tile, controller } = setup(ALL);
    charger.locked = 1;
    charger.paused = 1;
    poller.lastReading = charger.reading();
    await refused(controller.requestChargeNow(true, tile, NOW), 'DISABLED');
    await controller.requestLock(false, tile, LOCK);
    await controller.whenIdle();
    assert.deepEqual(charger.sent, ['Locked=0']);
    assert.equal(poller.lastReading.state.paused, true, 'Paused untouched');
  });

  it('lock with Paused 1 and the charger unlocked: allowed (nothing assumed about this untested case)', async () => {
    const { charger, poller, tile, controller } = setup(ALL);
    charger.paused = 1;
    poller.lastReading = charger.reading();
    await controller.requestLock(true, tile, LOCK);
    await controller.whenIdle();
    assert.deepEqual(charger.sent, ['Locked=1']);
  });

  it('not confirmed: the tile shows the value really read, a warning, no retry', async () => {
    const { clock, charger, poller, tile, controller, at } = setup(ALL);
    charger.ignoreWrites = true;
    await controller.requestChargeNow(true, tile, NOW);
    await clock.advance(6000);
    await controller.whenIdle();
    assert.equal(poller.lastReading?.state.timerEnabled, true, 'the real value is shown');
    assert.deepEqual(tile.events, ['hold true', 'release false']);
    assert.deepEqual(at('warn'), ['Garage: Charge now on not confirmed after 4 read(s) (Timer is 1, waiting for the schedule); not retried']);
    await clock.advance(600_000);
    assert.deepEqual(charger.sent, ['Timer=0'], 'never retried');
    const lock = setup(ALL);
    lock.charger.ignoreWrites = true;
    await lock.controller.requestLock(true, lock.tile, LOCK);
    await lock.clock.advance(6000);
    await lock.controller.whenIdle();
    assert.deepEqual(lock.at('warn'), ['Garage: lock not confirmed after 4 read(s) (charger is unlocked); not retried']);
  });

  it('write failure: WRITE_FAILED, cached value shown again, no retry; the pause late-application label is not affected', async () => {
    const { clock, charger, tile, controller, at } = setup(ALL);
    charger.writeError = new NetworkError('EHOSTUNREACH');
    await refused(controller.requestLock(true, tile, LOCK), 'WRITE_FAILED');
    assert.deepEqual(tile.events, ['hold true', 'release true']);
    assert.deepEqual(at('warn'), ['Garage: lock failed (V2C_NETWORK EHOSTUNREACH); not retried']);
    await clock.advance(600_000);
    assert.deepEqual(charger.sent, ['Locked=1']);
    assert.equal(controller.takeLateApplication(true), false);
  });

  it('a client without setLocked or setTimer: the write fails, nothing else is sent', async () => {
    const { clock, poller, tile, at } = setup(ALL);
    const writes: boolean[] = [];
    const client = {
      setPaused: async (paused: boolean) => {
        writes.push(paused);
        return { status: 200, contentType: null, bodyBytes: 0, durationMs: 1 };
      },
      getRealTimeData: async () => poller.lastReading ?? Promise.reject(new Error('none')),
    };
    const lines: string[] = [];
    const bare = new CommandController({
      name: 'Garage', host: '192.0.2.10', client, poller, now: () => clock.now, sleep: async () => undefined,
      log: { info: () => undefined, debug: () => undefined, warn: (message) => lines.push(message) }, commands: new Set(ALL),
    });
    await refused(bare.requestLock(true, tile, LOCK), 'WRITE_FAILED');
    assert.deepEqual(writes, []);
    assert.equal(at('warn').length, 0);
    assert.match(lines[0] ?? '', /lock failed/);
  });
});
