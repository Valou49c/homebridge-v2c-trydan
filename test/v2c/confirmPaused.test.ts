import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { CONFIRM_EXTRA_READS, CONFIRM_INTERVAL_MS, confirmFlag, confirmPaused } from '../../src/v2c/confirmPaused.js';
import { NetworkError } from '../../src/v2c/errors.js';
import { parseRealTimeData } from '../../src/v2c/parseRealTimeData.js';
import type { RealTimeReading } from '../../src/v2c/types.js';
import { LOCAL_RESPONSES, fixtureBody } from '../fixtures/v2c/responses.js';

function withPaused(paused: number): RealTimeReading {
  return parseRealTimeData({ ...(JSON.parse(fixtureBody(LOCAL_RESPONSES.realtimeConnected)) as Record<string, unknown>), Paused: paused });
}

function script(steps: (RealTimeReading | Error)[]) {
  let i = 0;
  return () => {
    const step = steps[Math.min(i++, steps.length - 1)];
    return step instanceof Error || step === undefined ? Promise.reject(step) : Promise.resolve(step);
  };
}

describe('confirmPaused', () => {
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };

  it('defaults: immediate read then 3 more, 2 s apart', () => {
    assert.equal(CONFIRM_EXTRA_READS, 3);
    assert.equal(CONFIRM_INTERVAL_MS, 2000);
  });

  it('confirmed at the first read, without waiting', async () => {
    sleeps.length = 0;
    const result = await confirmPaused(script([withPaused(1)]), true, { sleep });
    assert.deepEqual({ confirmed: result.confirmed, reads: result.reads, attempts: result.attempts }, { confirmed: true, reads: 1, attempts: 1 });
    assert.deepEqual(sleeps, []);
  });

  it('confirmed at the third read', async () => {
    sleeps.length = 0;
    const result = await confirmPaused(script([withPaused(0), withPaused(0), withPaused(1)]), true, { sleep });
    assert.equal(result.confirmed, true);
    assert.equal(result.attempts, 3);
    assert.deepEqual(sleeps, [2000, 2000]);
  });

  it('not confirmed after the immediate read and 3 more: last reading returned', async () => {
    sleeps.length = 0;
    const result = await confirmPaused(script([withPaused(1)]), false, { sleep });
    assert.equal(result.confirmed, false);
    assert.equal(result.attempts, 4);
    assert.equal(result.lastReading?.state.paused, true);
    assert.deepEqual(sleeps, [2000, 2000, 2000]);
  });

  it('read errors count as attempts and never throw', async () => {
    const offline = new NetworkError('EHOSTUNREACH');
    const result = await confirmPaused(script([offline, offline, withPaused(0)]), false, { sleep });
    assert.equal(result.confirmed, true);
    assert.equal(result.reads, 1);
    assert.equal(result.attempts, 3);
    const failed = await confirmPaused(script([offline]), true, { sleep });
    assert.equal(failed.confirmed, false);
    assert.equal(failed.lastError, offline);
    assert.equal(failed.lastReading, undefined);
  });

  it('a reading with an unknown Paused value never confirms', async () => {
    const result = await confirmPaused(script([withPaused(7)]), true, { sleep });
    assert.equal(result.confirmed, false);
  });
});

function withFields(fields: Record<string, unknown>): RealTimeReading {
  return parseRealTimeData({ ...(JSON.parse(fixtureBody(LOCAL_RESPONSES.realtimeConnected)) as Record<string, unknown>), ...fields });
}

describe('confirmFlag', () => {
  const sleep = async () => undefined;

  it('disabled (Locked) and timerEnabled (Timer): confirmed when the read value matches', async () => {
    const locked = await confirmFlag(script([withFields({ Locked: 0 }), withFields({ Locked: 1 })]), 'disabled', true, { sleep });
    assert.deepEqual({ confirmed: locked.confirmed, attempts: locked.attempts }, { confirmed: true, attempts: 2 });
    const timer = await confirmFlag(script([withFields({ Timer: 0 })]), 'timerEnabled', false, { sleep });
    assert.deepEqual({ confirmed: timer.confirmed, attempts: timer.attempts }, { confirmed: true, attempts: 1 });
  });

  it('only the requested flag counts', async () => {
    const result = await confirmFlag(script([withFields({ Paused: 1, Locked: 0, Timer: 1 })]), 'disabled', true, { sleep });
    assert.deepEqual({ confirmed: result.confirmed, reads: result.reads, attempts: result.attempts }, { confirmed: false, reads: 4, attempts: 4 });
  });

  it('an unexpected value never confirms; read errors count as attempts', async () => {
    const unknown = await confirmFlag(script([withFields({ Timer: 7 })]), 'timerEnabled', true, { sleep });
    assert.equal(unknown.confirmed, false);
    const failing = await confirmFlag(script([new NetworkError('ECONNRESET')]), 'disabled', false, { sleep });
    assert.deepEqual({ confirmed: failing.confirmed, reads: failing.reads, attempts: failing.attempts }, { confirmed: false, reads: 0, attempts: 4 });
  });

  it('confirmPaused is confirmFlag on paused', async () => {
    const result = await confirmPaused(script([withFields({ Paused: 1, Locked: 0 })]), true, { sleep });
    assert.equal(result.confirmed, true);
  });
});
