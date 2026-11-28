// LocalV2cClient against a real node:http server on 127.0.0.1 (simulated charger).
// The host validation rejects ports, so the client targets a fake host and an injected fetch
// rewrites only the origin to the ephemeral local port; the real Node fetch stack is used.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { InvalidPayloadError, NetworkError, TimeoutError } from '../../src/v2c/errors.js';
import { LocalV2cClient } from '../../src/v2c/localClient.js';
import { ChargeState } from '../../src/v2c/types.js';
import { LOCAL_RESPONSES, fixtureBody } from '../fixtures/v2c/responses.js';

const FAKE_HOST = 'charger.test';
const CHARGING = fixtureBody(LOCAL_RESPONSES.realtimeCharging);

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

const servers: Server[] = [];

async function startServer(handler: Handler): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

async function stopServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

after(async () => {
  await Promise.all(servers.filter((server) => server.listening).map(stopServer));
});

/** Real fetch, origin rewritten from http://charger.test to http://127.0.0.1:<port>. */
function localFetch(port: number): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    assert.ok(url.startsWith(`http://${FAKE_HOST}/`), 'the client only targets its configured host');
    return globalThis.fetch(url.replace(`http://${FAKE_HOST}/`, `http://127.0.0.1:${port}/`), init);
  }) as typeof fetch;
}

function clientFor(port: number, timeoutMs = 2000): LocalV2cClient {
  return new LocalV2cClient({ host: FAKE_HOST, timeoutMs, fetch: localFetch(port) });
}

describe('LocalV2cClient against a simulated charger (127.0.0.1)', () => {
  it('nominal: reads the charging fixture, with GET /RealTimeData and accept json', async () => {
    const seen: { method?: string; url?: string; accept?: string }[] = [];
    const { port } = await startServer((req, res) => {
      seen.push({ method: req.method, url: req.url, accept: req.headers.accept });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(CHARGING);
    });
    const reading = await clientFor(port).getRealTimeData();
    assert.equal(reading.state.chargeState, ChargeState.Charging);
    assert.equal(reading.state.chargePowerW, 6937.02);
    assert.equal(reading.state.setpointA, 32);
    assert.equal(reading.state.currentA[0], 31.25);
    assert.deepEqual(seen, [{ method: 'GET', url: '/RealTimeData', accept: 'application/json' }]);
  });

  it('slow server (headers beyond the timeout) -> TimeoutError', async () => {
    // The server would answer after 5 s; the client gives up at its 150 ms timeout. The bound (< 4 s) leaves a
    // wide margin for a loaded machine while proving that the client did not wait for the answer.
    const { port } = await startServer((_req, res) => {
      setTimeout(() => {
        if (!res.destroyed) {
          res.end(CHARGING);
        }
      }, 5000).unref();
    });
    const started = Date.now();
    await assert.rejects(clientFor(port, 150).getRealTimeData(), TimeoutError);
    assert.ok(Date.now() - started < 4000, 'gave up at the timeout');
  });

  it('slow body (headers sent, body stalls) -> TimeoutError', async () => {
    const { port } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(CHARGING.slice(0, 20));
    });
    await assert.rejects(clientFor(port, 150).getRealTimeData(), TimeoutError);
  });

  it('connection closed abruptly -> NetworkError', async () => {
    const { port } = await startServer((req) => {
      req.socket.destroy();
    });
    await assert.rejects(clientFor(port).getRealTimeData(), NetworkError);
  });

  it('connection closed in the middle of the body -> NetworkError', async () => {
    const { port } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(CHARGING.length) });
      res.write(CHARGING.slice(0, 50), () => res.socket?.destroy());
    });
    await assert.rejects(clientFor(port).getRealTimeData(), NetworkError);
  });

  it('302 redirect is refused and never followed', async () => {
    let followed = 0;
    const { port } = await startServer((req, res) => {
      if (req.url === '/elsewhere') {
        followed++;
        res.end(CHARGING);
        return;
      }
      res.writeHead(302, { location: '/elsewhere' });
      res.end();
    });
    await assert.rejects(clientFor(port).getRealTimeData(), NetworkError);
    assert.equal(followed, 0);
  });

  it('closed port -> NetworkError ECONNREFUSED', async () => {
    const { server, port } = await startServer(() => undefined);
    await stopServer(server);
    await assert.rejects(clientFor(port).getRealTimeData(), (error: unknown) => {
      assert.ok(error instanceof NetworkError);
      assert.equal(error.causeCode, 'ECONNREFUSED');
      assert.ok(!error.message.includes('127.0.0.1'), 'no address in the message');
      return true;
    });
  });

  it('chunked body over 64 KiB -> BODY_TOO_LARGE', async () => {
    const { port } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const chunk = ' '.repeat(16 * 1024);
      for (let i = 0; i < 6; i++) {
        res.write(chunk);
      }
      res.end(CHARGING);
    });
    await assert.rejects(clientFor(port).getRealTimeData(), (error: unknown) => {
      assert.ok(error instanceof InvalidPayloadError);
      assert.equal(error.reason, 'BODY_TOO_LARGE');
      return true;
    });
  });

  it('two simultaneous calls reach the server once', async () => {
    let hits = 0;
    const { port } = await startServer((_req, res) => {
      hits++;
      setTimeout(() => res.end(CHARGING), 50);
    });
    const client = clientFor(port);
    const [a, b] = await Promise.all([client.getRealTimeData(), client.getRealTimeData()]);
    assert.equal(a, b);
    assert.equal(hits, 1);
  });
});

describe('LocalV2cClient with host 127.0.0.1:<port> (development fake charger)', () => {
  it('reads with the real fetch, no rewriting: GET http://127.0.0.1:<port>/RealTimeData', async () => {
    const seen: { url?: string; host?: string }[] = [];
    const { port } = await startServer((req, res) => {
      seen.push({ url: req.url, host: req.headers.host });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(CHARGING);
    });
    const reading = await new LocalV2cClient({ host: `127.0.0.1:${port}`, timeoutMs: 2000 }).getRealTimeData();
    assert.equal(reading.state.chargeState, ChargeState.Charging);
    assert.deepEqual(seen, [{ url: '/RealTimeData', host: `127.0.0.1:${port}` }]);
  });

  it('a port on any other address is refused before any request', () => {
    for (const host of ['203.0.113.50:8080', '127.0.0.2:8080', 'localhost:8080']) {
      assert.throws(() => new LocalV2cClient({ host, fetch: (() => assert.fail('no request')) as typeof fetch }), TypeError);
    }
  });
});
