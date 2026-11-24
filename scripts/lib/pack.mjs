// Package checks: archive entry modes and package file list (pure: importing performs no I/O).

/** Modes accepted in the archive: regular files 644, directories 755. */
export const FILE_MODE = '-rw-r--r--';
export const DIR_MODE = 'drwxr-xr-x';

/**
 * Checks a `tar -tvzf` listing: returns the entries whose mode is not 644 (files) or 755 (directories).
 *
 * @param {string} listing output of `tar -tvzf <archive>`
 * @returns {{ entries: number, bad: string[] }}
 */
export function checkTarListing(listing) {
  const lines = listing.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  /** @type {string[]} */
  const bad = [];
  for (const line of lines) {
    const mode = line.split(/\s+/)[0] ?? '';
    const name = line.split(/\s+/).at(-1) ?? line;
    const expected = mode.startsWith('d') ? DIR_MODE : FILE_MODE;
    if (mode !== expected) {
      bad.push(`${mode} ${name}`);
    }
  }
  return { entries: lines.length, bad };
}

/** Files the published package may contain */
const PACKAGE_FILES = new Set(['LICENSE', 'README.md', 'config.schema.json', 'package.json']);

/**
 * Checks the file list of `npm pack --dry-run --json`: only LICENSE, README.md, config.schema.json,
 * package.json and dist/**, and the required ones present.
 *
 * @param {string[]} paths
 * @returns {{ unexpected: string[], missing: string[] }}
 */
export function checkPackFiles(paths) {
  const unexpected = paths.filter((path) => !PACKAGE_FILES.has(path) && !/^dist\/.+\.(?:js|d\.ts)(?:\.map)?$/.test(path));
  const required = [...PACKAGE_FILES, 'dist/index.js'];
  const missing = required.filter((path) => !paths.includes(path));
  return { unexpected, missing };
}
