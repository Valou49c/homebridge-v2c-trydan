import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { HttpStatusError, InvalidPayloadError, NetworkError, TimeoutError, WriteDisabledError } from '../../src/v2c/errors.js';
import { LocalV2cClient, MAX_BODY_BYTES, WRITE_ALLOWLIST } from '../../src/v2c/localClient.js';
import { LOCAL_RESPONSES, fixtureBody } from '../fixtures/v2c/responses.js';

// TEST-NET-1 documentation address (RFC 5737): never a real charger
const HOST = '192.0.2.10';

type Call = { url: string; init: RequestInit };

function writer(respond: () => Response | Promise<Response>, calls: Call[] = [], options: { allowWrites?: boolean; timeoutMs?: number } = {}) {
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return respond();
  }) as typeof fetch;
  let t = 0;
  return new LocalV2cClient({ host: HOST, fetch: fakeFetch, allowWrites: options.allowWrites ?? true, timeoutMs: options.timeoutMs, now: () => (t += 40) });
}

describe('LocalV2cClient.setPaused', () => {
  it('the allowlist is exactly { Paused: [0, 1], Locked: [0, 1], Timer: [0, 1] }, frozen', () => {
    assert.deepEqual(WRITE_ALLOWLIST, { Paused: [0, 1], Locked: [0, 1], Timer: [0, 1] });
    assert.ok(Object.isFrozen(WRITE_ALLOWLIST));
    for (const values of Object.values(WRITE_ALLOWLIST)) {
      assert.ok(Object.isFrozen(values));
    }
    assert.throws(() => {
      (WRITE_ALLOWLIST as Record<string, unknown>).Intensity = [6, 32];
    }, TypeError);
  });

  it('builds exactly http://<host>/write/Paused=1 and =0, GET, redirect error, timeout signal, no body', async () => {
    const calls: Call[] = [];
    const client = writer(() => new Response('', { status: 200 }), calls);
    await client.setPaused(true);
    await client.setPaused(false);
    assert.deepEqual(calls.map((call) => call.url), ['http://192.0.2.10/write/Paused=1', 'http://192.0.2.10/write/Paused=0']);
    for (const call of calls) {
      assert.equal(call.init.method, 'GET');
      assert.equal(call.init.redirect, 'error');
      assert.ok(call.init.signal instanceof AbortSignal);
      assert.equal(call.init.body, undefined);
    }
  });

  it('returns a summary only (status, Content-Type, length, duration), never the body', async () => {
    const result = await writer(() => new Response('OK private-looking-body', { status: 200, headers: { 'content-type': 'text/plain' } })).setPaused(true);
    assert.deepEqual(result, { status: 200, contentType: 'text/plain', bodyBytes: 23, durationMs: 40 });
    assert.ok(!JSON.stringify(result).includes('private-looking-body'));
  });

  it('2xx with an empty body is accepted (format unknown, confirmation comes from a read-back)', async () => {
    for (const status of [200, 201, 204]) {
      const result = await writer(() => new Response(null, { status })).setPaused(false);
      assert.equal(result.status, status);
      assert.equal(result.bodyBytes, 0);
    }
  });

  for (const status of [400, 403, 404, 500, 503]) {
    it(`HTTP ${status} -> HttpStatusError`, async () => {
      await assert.rejects(writer(() => new Response('no', { status })).setPaused(true), (error: unknown) => {
        assert.ok(error instanceof HttpStatusError);
        assert.equal(error.status, status);
        return true;
      });
    });
  }

  it('body over 64 KiB -> BODY_TOO_LARGE', async () => {
    const big = new Response(new Uint8Array(MAX_BODY_BYTES + 1));
    await assert.rejects(writer(() => big).setPaused(true), (error: unknown) => error instanceof InvalidPayloadError && error.reason === 'BODY_TOO_LARGE');
  });

  it('network error and timeout are typed, sent once (no retry)', async () => {
    const calls: Call[] = [];
    await assert.rejects(writer(() => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    }, calls).setPaused(true), (error: unknown) => error instanceof NetworkError && error.causeCode === 'ECONNREFUSED');
    assert.equal(calls.length, 1);
    await assert.rejects(writer(() => {
      throw new DOMException('aborted', 'TimeoutError');
    }, [], { timeoutMs: 5000 }).setPaused(true), (error: unknown) => error instanceof TimeoutError && error.timeoutMs === 5000);
  });

  it('two simultaneous writes are not deduplicated', async () => {
    const calls: Call[] = [];
    const client = writer(() => new Response(''), calls);
    await Promise.all([client.setPaused(true), client.setPaused(true)]);
    assert.equal(calls.length, 2);
  });

  it('refused without allowWrites (default): no request at all', async () => {
    const calls: Call[] = [];
    const readOnly = writer(() => new Response(''), calls, { allowWrites: false });
    assert.equal(readOnly.allowWrites, false);
    await assert.rejects(readOnly.setPaused(true), (error: unknown) => error instanceof WriteDisabledError && error.code === 'V2C_WRITE_DISABLED');
    const defaulted = new LocalV2cClient({ host: HOST, fetch: (async () => {
      calls.push({ url: 'unexpected', init: {} });
      return new Response('');
    }) as typeof fetch });
    await assert.rejects(defaulted.setPaused(false), WriteDisabledError);
    assert.deepEqual(calls, []);
  });

  it('no keyword or value outside the allowlist can be sent through the public API', async () => {
    const calls: Call[] = [];
    const client = writer(() => new Response(''), calls);
    for (const method of [client.setPaused, client.setLocked, client.setTimer]) {
      for (const value of [1, 0, 2, -1, Number.NaN, 'true', '1', null, undefined, {}, 'Intensity=32']) {
        await assert.rejects((method.bind(client) as (value: unknown) => Promise<unknown>)(value), TypeError);
      }
    }
    const publicMethods = Object.getOwnPropertyNames(LocalV2cClient.prototype).filter((name) => name !== 'constructor').sort();
    assert.deepEqual(publicMethods, ['getRealTimeData', 'setLocked', 'setPaused', 'setTimer']);
    assert.deepEqual(calls, []);
  });

  it('host injection attempts are refused at construction', () => {
    for (const host of ['1.2.3.4/write/Intensity=32', '1.2.3.4/write/Paused=1?', 'host/write/Locked=1', 'user@host', 'http://host', 'host:80', 'host#x']) {
      assert.throws(() => new LocalV2cClient({ host, allowWrites: true }), TypeError, host);
    }
  });

  it('a fresh read sends a new request even while another read is in flight', async () => {
    const calls: Call[] = [];
    let release: (response: Response) => void = () => undefined;
    const client = writer(() => (calls.length === 1 ? new Promise<Response>((resolve) => {
      release = resolve;
    }) : new Response(fixtureBody(LOCAL_RESPONSES.realtimeCharging))), calls);
    const shared = client.getRealTimeData();
    const fresh = await client.getRealTimeData({ fresh: true });
    assert.equal(calls.length, 2);
    assert.equal(fresh.state.chargeState, 'Charging');
    release(new Response(fixtureBody(LOCAL_RESPONSES.realtimeCharging)));
    await shared;
  });
});

describe('LocalV2cClient.setLocked and setTimer (supervised real test only, ADR 0004)', () => {
  it('build exactly http://<host>/write/Locked=1|0 and /write/Timer=1|0, GET, redirect error, no body', async () => {
    const calls: Call[] = [];
    const client = writer(() => new Response('"OK"', { status: 200 }), calls);
    await client.setLocked(true);
    await client.setLocked(false);
    await client.setTimer(true);
    await client.setTimer(false);
    assert.deepEqual(calls.map((call) => call.url), [
      'http://192.0.2.10/write/Locked=1',
      'http://192.0.2.10/write/Locked=0',
      'http://192.0.2.10/write/Timer=1',
      'http://192.0.2.10/write/Timer=0',
    ]);
    for (const call of calls) {
      assert.equal(call.init.method, 'GET');
      assert.equal(call.init.redirect, 'error');
      assert.equal(call.init.body, undefined);
    }
  });

  it('refused without allowWrites: no request', async () => {
    const calls: Call[] = [];
    const readOnly = writer(() => new Response(''), calls, { allowWrites: false });
    await assert.rejects(readOnly.setLocked(true), WriteDisabledError);
    await assert.rejects(readOnly.setTimer(false), WriteDisabledError);
    assert.deepEqual(calls, []);
  });

  it('HTTP error -> HttpStatusError, sent once (no retry)', async () => {
    const calls: Call[] = [];
    const client = writer(() => new Response('no', { status: 500 }), calls);
    await assert.rejects(client.setLocked(true), (error: unknown) => error instanceof HttpStatusError && error.status === 500);
    await assert.rejects(client.setTimer(true), HttpStatusError);
    assert.equal(calls.length, 2);
  });
});
