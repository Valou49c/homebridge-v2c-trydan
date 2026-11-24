// Guard of the single write path (ADR 0002).
// - "/read" must never appear anywhere in src/.
// - "/write" must appear exactly once in src/: the WRITE_PREFIX constant of src/v2c/localClient.ts,
//   from which the client builds the allowlisted URLs only.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const WRITE_FILE = 'v2c/localClient.ts';
const WRITE_LINE = 'const WRITE_PREFIX = \'/write/\';';

function filesUnder(dir: string, extensions: string[]): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((name) => name.split('\\').join('/'))
    .filter((name) => extensions.some((extension) => name.endsWith(extension)))
    .sort();
}

/** Lines containing `needle`, case-insensitive. */
function linesWith(content: string, needle: string): string[] {
  return content.split('\n').filter((line) => line.toLowerCase().includes(needle));
}

describe('write path guard: src/', () => {
  const srcDir = `${ROOT}src/`;
  const files = filesUnder(srcDir, ['.ts']);

  it('scans the source files', () => {
    assert.ok(files.includes(WRITE_FILE));
    assert.ok(files.length >= 10, `${files.length} files`);
  });

  it('no file under src/ contains "/read"', () => {
    for (const file of files) {
      assert.deepEqual(linesWith(readFileSync(srcDir + file, 'utf8'), '/read'), [], file);
    }
  });

  it('"/write" appears exactly once in src/: the WRITE_PREFIX constant of the client', () => {
    const hits: string[] = [];
    for (const file of files) {
      for (const line of linesWith(readFileSync(srcDir + file, 'utf8'), '/write')) {
        hits.push(`${file}: ${line.trim()}`);
      }
    }
    assert.deepEqual(hits, [`${WRITE_FILE}: ${WRITE_LINE}`]);
  });
});

// Compiled output (what Homebridge runs and what the package contains). `npm run check` builds
// dist/ before the tests; run `npm run build` first when running `npm test` alone.
// - .js: same rule as src/ (the compiled WRITE_PREFIX line is the only "/write").
// - .js.map: accepted only because they hold no source text (tsc sourceMap without inlineSources:
//   "mappings" and "sources" paths only, no "sourcesContent"); the test checks both facts.
// - .d.ts: accepted because they only declare the public API; WRITE_PREFIX is not exported, so
//   no "/write" may appear there.
describe('write path guard: dist/', () => {
  const distDir = `${ROOT}dist/`;
  const files = filesUnder(distDir, ['.js', '.js.map', '.d.ts']);
  const content = (file: string) => readFileSync(distDir + file, 'utf8');

  it('dist/ is built (run npm run build first)', () => {
    assert.ok(files.includes('v2c/localClient.js'), 'dist/v2c/localClient.js missing: run npm run build');
    assert.ok(files.includes('v2c/localClient.js.map'));
    assert.ok(files.includes('v2c/localClient.d.ts'));
  });

  it('no "/read" anywhere in dist/ (.js, .js.map, .d.ts)', () => {
    for (const file of files) {
      assert.deepEqual(linesWith(content(file), '/read'), [], file);
    }
  });

  it('"/write" appears exactly once in dist/: the compiled WRITE_PREFIX line', () => {
    const hits: string[] = [];
    for (const file of files) {
      for (const line of linesWith(content(file), '/write')) {
        hits.push(`${file}: ${line.trim()}`);
      }
    }
    assert.deepEqual(hits, [`v2c/localClient.js: ${WRITE_LINE}`]);
  });

  it('source maps carry no source text (no sourcesContent)', () => {
    for (const file of files.filter((name) => name.endsWith('.js.map'))) {
      const map = JSON.parse(content(file)) as Record<string, unknown>;
      assert.equal(map.sourcesContent, undefined, file);
    }
  });

  it('declarations do not export the write prefix', () => {
    assert.ok(!content('v2c/localClient.d.ts').includes('WRITE_PREFIX:'));
  });
});
