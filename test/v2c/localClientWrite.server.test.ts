// End-to-end write + read-back against a simulated charger (node:http on 127.0.0.1) that applies
// Paused at a given read after the write (exact order, independent of the machine's speed) or after a
// delay. Real Node fetch; the injected fetch only rewrites the origin.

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

/**
 * When a write takes effect: `{ delayMs }` after its answer, `{ onRead: n }` when the n-th RealTimeData read after it
 * is served (the reads before still show the old value), undefined: acknowledged but never applied.
 */
type Apply = { delayMs: number } | { onRead: number } | undefined;

async function simulatedCharger(apply: Apply, writeStatus = 200, redirectWrites = false): Promise<SimulatedCharger> {
  let paused = 0;
  let pending: { value: number; readsLeft: number } | undefined;
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    requests.push(`${req.method} ${url}`);
    if (req.method === 'GET' && url === '/RealTimeData') {
      if (pending !== undefined && --pending.readsLeft <= 0) {
        paused = pending.value;
        pending = undefined;
      }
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
      if (apply !== undefined && 'delayMs' in apply) {
        setTimeout(() => {
          paused = value;
        }, apply.delayMs);
      } else if (apply !== undefined) {
        pending = { value, readsLeft: apply.onRead };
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
  it('pause applied at the 2nd read after the write: the first read-back still shows the old value, the 2nd confirms', async () => {
    const charger = await simulatedCharger({ onRead: 2 });
    const client = clientFor(charger.port);
    const result = await client.setPaused(true);
    assert.equal(result.status, 200);
    assert.equal(result.contentType, 'text/plain');
    assert.equal(result.bodyBytes, 2);
    const confirmation = await confirmPaused(() => client.getRealTimeData({ fresh: true }), true, { intervalMs: 50 });
    assert.equal(confirmation.confirmed, true);
    assert.equal(confirmation.reads, 2, 'not confirmed by the first read-back, which still showed the old value');
    assert.equal(charger.paused(), 1);
    assert.deepEqual(charger.requests, ['GET /write/Paused=1', 'GET /RealTimeData', 'GET /RealTimeData']);
  });

  it('pause applied after a short delay: confirmed in the end (the exact order is covered by the test above)', async () => {
    const charger = await simulatedCharger({ delayMs: 20 });
    const client = clientFor(charger.port);
    await client.setPaused(true);
    // A wide budget (up to 21 reads 100 ms apart) so that a loaded machine never runs out of reads
    const confirmation = await confirmPaused(() => client.getRealTimeData({ fresh: true }), true, { intervalMs: 100, extraReads: 20 });
    assert.equal(confirmation.confirmed, true);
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
    const charger = await simulatedCharger({ delayMs: 0 });
    const client = clientFor(charger.port);
    await client.setPaused(true);
    await client.setPaused(false);
    await client.getRealTimeData();
    for (const request of charger.requests) {
      assert.ok(['GET /write/Paused=1', 'GET /write/Paused=0', 'GET /RealTimeData'].includes(request), request);
    }
  });

  it('a redirected write is refused and not followed', async () => {
    const charger = await simulatedCharger({ delayMs: 0 }, 200, true);
    await assert.rejects(clientFor(charger.port).setPaused(true), NetworkError);
    assert.ok(!charger.requests.includes('GET /elsewhere'));
  });
});
