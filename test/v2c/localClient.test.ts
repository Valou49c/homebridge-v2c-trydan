import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { HttpStatusError, InvalidPayloadError, NetworkError, TimeoutError, V2cError } from '../../src/v2c/errors.js';
import { DEFAULT_TIMEOUT_MS, LocalV2cClient, MAX_BODY_BYTES, isValidHost } from '../../src/v2c/localClient.js';
import { ChargeState } from '../../src/v2c/types.js';
import { LOCAL_RESPONSES, fixtureBody } from '../fixtures/v2c/responses.js';

// TEST-NET-1 documentation address (RFC 5737): never a real charger
const HOST = '192.0.2.10';
const CHARGING = fixtureBody(LOCAL_RESPONSES.realtimeCharging);

type Call = { url: string; init: RequestInit };

function fakeFetch(respond: () => Response | Promise<Response>, calls: Call[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return respond();
  }) as typeof fetch;
}

function client(respond: () => Response | Promise<Response>, calls: Call[] = [], timeoutMs?: number): LocalV2cClient {
  return new LocalV2cClient({ host: HOST, fetch: fakeFetch(respond, calls), ...(timeoutMs === undefined ? {} : { timeoutMs }) });
}

async function assertRejects<T extends V2cError>(promise: Promise<unknown>, type: abstract new (...args: never[]) => T, check?: (error: T) => void) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof type, `expected ${type.name}, got ${String(error)}`);
    assert.ok(!error.message.includes(HOST), 'error messages never contain the host');
    check?.(error);
    return true;
  });
}

function streamOf(chunks: number, chunkSize: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= chunks) {
        controller.close();
        return;
      }
      sent++;
      controller.enqueue(new Uint8Array(chunkSize).fill(0x20));
    },
  });
}

describe('LocalV2cClient request', () => {
  it('sends exactly GET http://<host>/RealTimeData, redirect error, accept json, with a timeout signal', async () => {
    const calls: Call[] = [];
    await client(() => new Response(CHARGING), calls).getRealTimeData();
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    assert.equal(call.url, 'http://192.0.2.10/RealTimeData');
    assert.equal(call.init.method, 'GET');
    assert.equal(call.init.redirect, 'error');
    assert.deepEqual(call.init.headers, { accept: 'application/json' });
    assert.ok(call.init.signal instanceof AbortSignal);
    assert.equal(call.init.body, undefined);
  });

  it('uses a 5 s default timeout', () => {
    assert.equal(DEFAULT_TIMEOUT_MS, 5000);
    assert.equal(new LocalV2cClient({ host: HOST }).timeoutMs, 5000);
  });

  it('rejects an invalid timeout', () => {
    for (const timeoutMs of [0, -1, 1.5, NaN, Infinity]) {
      assert.throws(() => new LocalV2cClient({ host: HOST, timeoutMs }), TypeError);
    }
  });
});

describe('LocalV2cClient responses (fake fetch)', () => {
  it('200 -> parsed state and warnings', async () => {
    const reading = await client(() => new Response(CHARGING, { headers: { 'content-type': 'application/json' } })).getRealTimeData();
    assert.equal(reading.state.chargeState, ChargeState.Charging);
    assert.equal(reading.state.chargePowerW, 6937.02);
    assert.equal(reading.state.setpointA, 32);
    assert.equal(reading.state.currentA[0], 31.25);
    assert.deepEqual(reading.warnings, []);
  });

  it('a non-JSON Content-Type is tolerated', async () => {
    const reading = await client(() => new Response(CHARGING, { headers: { 'content-type': 'text/html' } })).getRealTimeData();
    assert.equal(reading.state.chargeState, ChargeState.Charging);
  });

  for (const status of [404, 500, 301, 199 + 1 + 103]) {
    it(`HTTP ${status} -> HttpStatusError`, async () => {
      await assertRejects(client(() => new Response('nope', { status })).getRealTimeData(), HttpStatusError, (error) => {
        assert.equal(error.status, status);
        assert.equal(error.code, 'V2C_HTTP_STATUS');
      });
    });
  }

  it('empty body (200 or 204) -> InvalidPayloadError EMPTY_BODY', async () => {
    for (const make of [() => new Response(''), () => new Response(null, { status: 204 }), () => new Response('  \n')]) {
      await assertRejects(client(make).getRealTimeData(), InvalidPayloadError, (error) => assert.equal(error.reason, 'EMPTY_BODY'));
    }
  });

  it('non-JSON body -> INVALID_JSON; JSON that is not an object -> NOT_AN_OBJECT', async () => {
    await assertRejects(client(() => new Response('<html>oops</html>')).getRealTimeData(), InvalidPayloadError,
      (error) => assert.equal(error.reason, 'INVALID_JSON'));
    await assertRejects(client(() => new Response('[1,2]')).getRealTimeData(), InvalidPayloadError,
      (error) => assert.equal(error.reason, 'NOT_AN_OBJECT'));
  });

  it('a missing required field is reported by name', async () => {
    const payload = JSON.parse(CHARGING) as Record<string, unknown>;
    delete payload.Locked;
    await assertRejects(client(() => new Response(JSON.stringify(payload))).getRealTimeData(), InvalidPayloadError, (error) => {
      assert.equal(error.reason, 'MISSING_FIELD');
      assert.equal(error.field, 'Locked');
    });
  });

  it('body larger than 64 KiB, declared by Content-Length -> BODY_TOO_LARGE without reading', async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const response = new Response(body, { headers: { 'content-length': String(MAX_BODY_BYTES + 1) } });
    await assertRejects(client(() => response).getRealTimeData(), InvalidPayloadError, (error) => assert.equal(error.reason, 'BODY_TOO_LARGE'));
    assert.ok(pulled <= 1, 'the body is not read');
  });

  it('body larger than 64 KiB without Content-Length -> BODY_TOO_LARGE, reading stops early', async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(16 * 1024).fill(0x20));
      },
    });
    await assertRejects(client(() => new Response(body)).getRealTimeData(), InvalidPayloadError, (error) => assert.equal(error.reason, 'BODY_TOO_LARGE'));
    assert.ok(pulled <= 7, `read ${pulled} chunks of 16 KiB`);
  });

  it('a body of exactly 64 KiB is accepted (then parsed)', async () => {
    const padding = ' '.repeat(MAX_BODY_BYTES - Buffer.byteLength(CHARGING));
    const reading = await client(() => new Response(CHARGING + padding)).getRealTimeData();
    assert.equal(reading.state.chargeState, ChargeState.Charging);
    await assertRejects(client(() => new Response(streamOf(4, 16 * 1024 + 1))).getRealTimeData(), InvalidPayloadError);
  });

  it('network exception -> NetworkError with the cause code only', async () => {
    const failing = () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ECONNREFUSED ${HOST}:80`), { code: 'ECONNREFUSED' }) });
    };
    await assertRejects(client(failing).getRealTimeData(), NetworkError, (error) => {
      assert.equal(error.code, 'V2C_NETWORK');
      assert.equal(error.causeCode, 'ECONNREFUSED');
    });
    await assertRejects(client(() => {
      throw new TypeError('fetch failed');
    }).getRealTimeData(), NetworkError, (error) => assert.equal(error.causeCode, undefined));
  });

  it('timeout or abort -> TimeoutError', async () => {
    for (const name of ['TimeoutError', 'AbortError']) {
      await assertRejects(client(() => {
        throw new DOMException('The operation was aborted', name);
      }, [], 1234).getRealTimeData(), TimeoutError, (error) => {
        assert.equal(error.code, 'V2C_TIMEOUT');
        assert.equal(error.timeoutMs, 1234);
      });
    }
  });

  it('the timeout signal really fires (fake fetch that honours the signal)', async () => {
    // AbortSignal.timeout uses an unref'd timer: keep the event loop alive like a real socket would
    const hanging = (async (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const keepAlive = setTimeout(() => reject(new Error('signal never fired')), 5000);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(keepAlive);
        reject(init.signal?.reason);
      });
    })) as typeof fetch;
    const slow = new LocalV2cClient({ host: HOST, timeoutMs: 30, fetch: hanging });
    await assertRejects(slow.getRealTimeData(), TimeoutError);
  });
});

describe('LocalV2cClient deduplication', () => {
  it('two simultaneous calls share one request, a later call sends a new one', async () => {
    const calls: Call[] = [];
    let release: (response: Response) => void = () => undefined;
    const c = client(() => (calls.length > 1 ? new Response(CHARGING) : new Promise<Response>((resolve) => {
      release = resolve;
    })), calls);
    const first = c.getRealTimeData();
    const second = c.getRealTimeData();
    assert.equal(first, second);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1);
    release(new Response(CHARGING));
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a, b);
    const third = await c.getRealTimeData();
    assert.notEqual(third, a);
    assert.equal(calls.length, 2);
  });

  it('a failed shared request is not cached', async () => {
    const calls: Call[] = [];
    let fail = true;
    const c = client(() => (fail ? new Response('', { status: 500 }) : new Response(CHARGING)), calls);
    await Promise.all([
      assert.rejects(c.getRealTimeData(), HttpStatusError),
      assert.rejects(c.getRealTimeData(), HttpStatusError),
    ]);
    assert.equal(calls.length, 1);
    fail = false;
    assert.equal((await c.getRealTimeData()).state.chargeState, ChargeState.Charging);
    assert.equal(calls.length, 2);
  });
});

describe('host validation', () => {
  const VALID = ['198.51.100.50', '192.0.2.1', '0.0.0.0', '255.255.255.255', 'trydan', 'trydan.local', 'v2c-trydan', 'TRYDAN-01.lan', 'a', 'a1.b2.c3',
    // Development fake charger only
    '127.0.0.1:8080', '127.0.0.1:1', '127.0.0.1:65535'];
  const INVALID = [
    '', ' ', '198.51.100.50 ', ' trydan', 'try dan',
    'http://198.51.100.50', 'http://host', '//host', 'host/', '1.2.3.4/write/Paused=1', '1.2.3.4/RealTimeData',
    'host?x', 'host?x=1', 'host#frag', 'user@host', 'user:pass@host',
    '198.51.100.50:80', 'host:8080', '[::1]', '::1', 'fe80::1', '2001:db8::1',
    '256.1.1.1', '1.2.3', '1.2.3.4.5', '01.2.3.4', '1..2.3', '.host', 'host.', '-host', 'host-', 'ho_st',
    // A port is accepted for 127.0.0.1 only
    '127.0.0.1:0', '127.0.0.1:65536', '127.0.0.1:080', '127.0.0.1:', '127.0.0.1:8080:1', '127.0.0.1:8080/x',
    '127.0.0.2:8080', '0.0.0.0:8080', 'localhost:8080', '203.0.113.50:8080', '192.0.2.1:80', ' 127.0.0.1:8080',
    'host\n', 'host\t', 'hôte', 'a'.repeat(64), `${'a'.repeat(63)}.`.repeat(5),
  ];

  it('accepts IPv4 addresses and simple host names', () => {
    for (const host of VALID) {
      assert.equal(isValidHost(host), true, JSON.stringify(host));
      assert.doesNotThrow(() => new LocalV2cClient({ host }));
    }
  });

  it('rejects schemes, paths, query, fragment, credentials, ports, IPv6, spaces and injections', () => {
    for (const host of INVALID) {
      assert.equal(isValidHost(host), false, JSON.stringify(host));
      assert.throws(() => new LocalV2cClient({ host }), (error: unknown) => {
        assert.ok(error instanceof TypeError);
        // Raw value, at least 3 characters (a lone space is in any sentence)
        assert.ok(host.length < 3 || !error.message.includes(host), 'the invalid host is not echoed');
        return true;
      });
    }
  });

  it('the only URL ever built is http://<host>/RealTimeData', async () => {
    for (const host of VALID) {
      const calls: Call[] = [];
      await new LocalV2cClient({ host, fetch: fakeFetch(() => new Response(CHARGING), calls) }).getRealTimeData();
      assert.equal(calls[0]?.url, `http://${host}/RealTimeData`);
      assert.equal(new URL(calls[0]?.url ?? '').pathname, '/RealTimeData');
    }
  });
});
