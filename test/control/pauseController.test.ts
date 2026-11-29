import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ControlRefusedError, MIN_WRITE_INTERVAL_MS, PauseController } from '../../src/control/pauseController.js';
import type { OutletDisplay, PollerView } from '../../src/control/pauseController.js';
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

function setup() {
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
  const controller = new PauseController({
    name: 'Garage', host: '192.0.2.10', client: charger, poller, log, now: () => clock.now,
    sleep: (ms) => new Promise<void>((resolve) => {
      clock.setTimeout(resolve, ms);
    }),
  });
  const at = (level: string) => lines.filter((line) => line.level === level).map((line) => line.message);
  return { clock, charger, poller, display, controller, at, lines };
}

async function refused(promise: Promise<unknown>, reason: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof ControlRefusedError && error.reason === reason);
}

describe('PauseController: commands', () => {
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

describe('PauseController: refusals', () => {
  it('offline', async () => {
    const { charger, poller, display, controller, at } = setup();
    poller.online = false;
    await refused(controller.requestOn(false, display), 'OFFLINE');
    assert.deepEqual(charger.writes, []);
    assert.deepEqual(at('warn'), ['Garage: pause requested by HomeKit refused (charger offline)']);
  });

  it('never read yet (online undefined)', async () => {
    const { poller, display, controller } = setup();
    poller.online = undefined;
    await refused(controller.requestOn(false, display), 'OFFLINE');
  });

  it('stale cache', async () => {
    const { charger, poller, display, controller } = setup();
    poller.fresh = false;
    await refused(controller.requestOn(false, display), 'STALE');
    assert.deepEqual(charger.writes, []);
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
});

describe('PauseController: duplicate HomeKit sets', () => {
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

describe('PauseController: symmetric logs for pause and resume', () => {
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

