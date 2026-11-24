import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { CONFIRM_EXTRA_READS, CONFIRM_INTERVAL_MS, confirmPaused } from '../../src/v2c/confirmPaused.js';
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
