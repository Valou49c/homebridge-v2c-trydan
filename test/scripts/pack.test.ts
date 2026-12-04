import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { checkPackFiles, checkTarListing } from '../../scripts/lib/pack.mjs';

describe('scripts/lib/pack.mjs checkTarListing', () => {
  it('accepts files 644 and directories 755', () => {
    const listing = [
      '-rw-r--r-- 0/0   1500 1985-10-26 08:15 package/package.json',
      '-rw-r--r-- 0/0    282 1985-10-26 08:15 package/dist/index.js',
      'drwxr-xr-x 0/0      0 1985-10-26 08:15 package/dist',
      '',
    ].join('\n');
    assert.deepEqual(checkTarListing(listing), { entries: 3, bad: [] });
  });

  it('reports 600/700 entries (umask 077) and executable files', () => {
    const listing = [
      '-rw------- 0/0   1500 1985-10-26 08:15 package/package.json',
      'drwx------ 0/0      0 1985-10-26 08:15 package/dist',
      '-rwxr-xr-x 0/0    282 1985-10-26 08:15 package/dist/index.js',
      '-rw-r--r-- 0/0    100 1985-10-26 08:15 package/README.md',
    ].join('\n');
    assert.deepEqual(checkTarListing(listing), {
      entries: 4,
      bad: ['-rw------- package/package.json', 'drwx------ package/dist', '-rwxr-xr-x package/dist/index.js'],
    });
  });
});

describe('scripts/lib/pack.mjs checkPackFiles', () => {
  const EXPECTED = ['LICENSE', 'README.md', 'config.schema.json', 'package.json', 'dist/index.js', 'dist/index.d.ts', 'dist/index.js.map',
    'dist/matter/legacy.js', 'dist/matter/legacy.d.ts.map'];

  it('accepts LICENSE, README.md, config.schema.json, package.json and dist/**', () => {
    assert.deepEqual(checkPackFiles(EXPECTED), { unexpected: [], missing: [] });
  });

  it('reports anything else, and a missing required file', () => {
    const paths = [...EXPECTED.filter((path) => path !== 'config.schema.json'), 'src/index.ts', 'test/hbConfig/config.json', '.env', 'dist/notes.txt'];
    assert.deepEqual(checkPackFiles(paths), {
      unexpected: ['src/index.ts', 'test/hbConfig/config.json', '.env', 'dist/notes.txt'],
      missing: ['config.schema.json'],
    });
  });
});

describe('package.json funding', () => {
  it('points to a GitHub Sponsors page over https', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
      funding?: { type?: unknown; url?: unknown };
    };
    assert.equal(pkg.funding?.type, 'github');
    const raw = pkg.funding?.url;
    assert.ok(typeof raw === 'string');
    const url = new URL(raw);
    assert.equal(url.protocol, 'https:');
    assert.equal(url.hostname, 'github.com');
    assert.match(url.pathname, /^\/sponsors\/[A-Za-z0-9-]+$/);
  });
});
