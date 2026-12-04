// Guard: the tests run real HAP services from the devDependency @homebridge/hap-nodejs, which must be the exact
// version shipped by the locked homebridge (CLAUDE.md). Reads package.json and package-lock.json only, not
// node_modules: the CI jobs that swap in the hap-nodejs of Homebridge 1.x (npm install --no-save) stay green.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const HAP = '@homebridge/hap-nodejs';

interface LockEntry {
  version?: string;
  dependencies?: Record<string, string>;
}

function readJson(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../../${name}`, import.meta.url), 'utf8'));
}

describe('devDependencies: @homebridge/hap-nodejs matches the locked homebridge', () => {
  const pkg = readJson('package.json') as { devDependencies?: Record<string, string> };
  const lock = readJson('package-lock.json') as { packages?: Record<string, LockEntry> };
  const homebridge = lock.packages?.['node_modules/homebridge'];
  const hap = lock.packages?.[`node_modules/${HAP}`];

  it('package.json pins hap-nodejs to an exact version, the one homebridge depends on', () => {
    const pinned = pkg.devDependencies?.[HAP];
    assert.ok(pinned !== undefined && /^\d+\.\d+\.\d+$/.test(pinned), `${HAP} must be an exact version, got ${String(pinned)}`);
    assert.equal(pinned, homebridge?.dependencies?.[HAP]);
  });

  it('the lock has a single hap-nodejs, at that version (no copy nested under homebridge)', () => {
    assert.equal(hap?.version, pkg.devDependencies?.[HAP]);
    assert.equal(lock.packages?.[`node_modules/homebridge/node_modules/${HAP}`], undefined);
  });
});
