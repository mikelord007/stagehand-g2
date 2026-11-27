/* global console, process */
// Zips apps/extension/build/ into <repo>/artifacts/stagehand-extension-<version>.zip
import { zipSync } from 'fflate';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = join(root, 'build');
const repoRoot = join(root, '..', '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

if (!existsSync(join(buildDir, 'manifest.json'))) {
  console.error('build/manifest.json missing — run `npm run build -w apps/extension` first');
  process.exit(1);
}
const manifest = JSON.parse(readFileSync(join(buildDir, 'manifest.json'), 'utf8'));
if (manifest.version !== pkg.version) {
  console.error(`manifest version ${manifest.version} != package version ${pkg.version}`);
  process.exit(1);
}

/** @type {Record<string, Uint8Array>} */
const files = {};
const walk = (dir) => {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else files[relative(buildDir, p).split('\\').join('/')] = new Uint8Array(readFileSync(p));
  }
};
walk(buildDir);

// Fixed mtime → reproducible archive bytes for identical builds.
const zip = zipSync(files, { level: 9, mtime: new Date('2026-01-01T00:00:00Z') });
const outDir = join(repoRoot, 'artifacts');
mkdirSync(outDir, { recursive: true });
const outFile = join(outDir, `stagehand-extension-${pkg.version}.zip`);
writeFileSync(outFile, zip);
console.log(`packaged ${Object.keys(files).length} files (${zip.length} bytes) → ${outFile}`);
