#!/usr/bin/env node
// npm run check:pack (CI): runs `npm pack --dry-run --json` and fails when the package would contain anything
// other than LICENSE, README.md, config.schema.json, package.json and dist/** (or misses one of them).
// Read-only: --dry-run writes no archive. Run after `npm run build`.

import { execFileSync } from 'node:child_process';

import { checkPackFiles } from './lib/pack.mjs';

const output = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8' });
const [pack] = /** @type {{ name: string, version: string, files: { path: string }[] }[]} */ (JSON.parse(output));
if (pack === undefined) {
  process.stderr.write('npm pack returned no package\n');
  process.exit(1);
}
const { unexpected, missing } = checkPackFiles(pack.files.map((file) => file.path));
if (unexpected.length > 0 || missing.length > 0) {
  process.stderr.write(`${pack.name}@${pack.version}: unexpected ${JSON.stringify(unexpected)}, missing ${JSON.stringify(missing)}\n`);
  process.exit(1);
}
process.stdout.write(`${pack.name}@${pack.version}: ${pack.files.length} files, content as expected\n`);
