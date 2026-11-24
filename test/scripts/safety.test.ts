import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';

describe('script libraries import safety', () => {
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;

  before(() => {
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error('network access is forbidden in tests');
    }) as typeof fetch;
  });

  after(() => {
    globalThis.fetch = realFetch;
  });

  it('importing the libraries performs no network call', async () => {
    // Every library present (the public repository has a subset of them)
    const libs = readdirSync(new URL('../../scripts/lib/', import.meta.url)).filter((name) => name.endsWith('.mjs'));
    assert.ok(libs.includes('fake-charger.mjs') && libs.includes('pack.mjs'));
    for (const lib of libs) {
      // Fresh module instance (query string) so that top-level code really runs here
      await import(`${new URL(`../../scripts/lib/${lib}`, import.meta.url).href}?fresh=${Date.now()}`);
    }
    assert.equal(fetchCalls, 0);
  });
});
