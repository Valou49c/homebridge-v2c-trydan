// End-to-end write + read-back against a simulated charger (node:http on 127.0.0.1) that applies
// Paused after a delay. Real Node fetch; the injected fetch only rewrites the origin.

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { confirmPaused } from '../../src/v2c/confirmPaused.js';
import { NetworkError } from '../../src/v2c/errors.js';
import { LocalV2cClient } from '../../src/v2c/localClient.js';
import { LOCAL_RESPONSES, fixtureBody } from '../fixtures/v2c/responses.js';

const FAKE_HOST = 'charger.test';
const servers: Server[] = [];

after(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

interface SimulatedCharger {
  port: number;
  requests: string[];
  paused: () => number;
}

/** applyDelayMs: delay before a write takes effect; undefined: writes are acknowledged but never applied. */
async function simulatedCharger(applyDelayMs: number | undefined, writeStatus = 200, redirectWrites = false): Promise<SimulatedCharger> {
  let paused = 0;
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    requests.push(`${req.method} ${url}`);
    if (req.method === 'GET' && url === '/RealTimeData') {
      const payload = JSON.parse(fixtureBody(LOCAL_RESPONSES.realtimeConnected)) as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...payload, Paused: paused }));
      return;
    }
    const match = /^\/write\/Paused=([01])$/.exec(url);
    if (req.method === 'GET' && match !== null) {
      if (redirectWrites) {
        res.writeHead(302, { location: '/elsewhere' });
        res.end();
        return;
      }
      const value = Number(match[1]);
      if (applyDelayMs !== undefined) {
        setTimeout(() => {
          paused = value;
        }, applyDelayMs);
      }
      res.writeHead(writeStatus, { 'content-type': 'text/plain' });
      res.end('OK');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, requests, paused: () => paused };
}

function clientFor(port: number): LocalV2cClient {
  const localFetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    assert.ok(url.startsWith(`http://${FAKE_HOST}/`));
    return globalThis.fetch(url.replace(`http://${FAKE_HOST}/`, `http://127.0.0.1:${port}/`), init);
  }) as typeof fetch;
  return new LocalV2cClient({ host: FAKE_HOST, allowWrites: true, fetch: localFetch });
}

describe('write and read-back against a simulated charger (127.0.0.1)', () => {
  it('pause applied after a delay: confirmed by a later read-back', async () => {
    const charger = await simulatedCharger(150);
    const client = clientFor(charger.port);
    const result = await client.setPaused(true);
    assert.equal(result.status, 200);
    assert.equal(result.contentType, 'text/plain');
    assert.equal(result.bodyBytes, 2);
    const confirmation = await confirmPaused(() => client.getRealTimeData({ fresh: true }), true, { intervalMs: 100 });
    assert.equal(confirmation.confirmed, true);
    assert.ok(confirmation.reads >= 2, `${confirmation.reads} reads: the first one still showed the old value`);
    assert.equal(charger.paused(), 1);
    assert.deepEqual(charger.requests.filter((request) => request.includes('write')), ['GET /write/Paused=1']);
  });

  it('resume acknowledged but never applied: not confirmed after 4 reads, single write', async () => {
    const charger = await simulatedCharger(undefined);
    const client = clientFor(charger.port);
    await client.setPaused(false);
    const confirmation = await confirmPaused(() => client.getRealTimeData({ fresh: true }), false, { intervalMs: 50 });
    // Paused is already 0 here: confirmed immediately. Ask for a pause instead to see a non-confirmation.
    assert.equal(confirmation.confirmed, true);
    await client.setPaused(true);
    const pause = await confirmPaused(() => client.getRealTimeData({ fresh: true }), true, { intervalMs: 50 });
    assert.equal(pause.confirmed, false);
    assert.equal(pause.attempts, 4);
    assert.deepEqual(charger.requests.filter((request) => request.includes('write')), ['GET /write/Paused=0', 'GET /write/Paused=1']);
  });

  it('only the allowlisted paths ever reach the charger', async () => {
    const charger = await simulatedCharger(0);
    const client = clientFor(charger.port);
    await client.setPaused(true);
    await client.setPaused(false);
    await client.getRealTimeData();
    for (const request of charger.requests) {
      assert.ok(['GET /write/Paused=1', 'GET /write/Paused=0', 'GET /RealTimeData'].includes(request), request);
    }
  });

  it('a redirected write is refused and not followed', async () => {
    const charger = await simulatedCharger(0, 200, true);
    await assert.rejects(clientFor(charger.port).setPaused(true), NetworkError);
    assert.ok(!charger.requests.includes('GET /elsewhere'));
  });
});
