// Verifies that every deliverable artifact exists and is non-empty.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const checks = [
  ['Extension unpacked manifest', 'apps/extension/build/manifest.json'],
  ['Extension service worker', 'apps/extension/build/background.js'],
  ['Extension content script', 'apps/extension/build/content.js'],
  ['Dashboard build', 'apps/hub/dist/index.html'],
  ['Server bundle', 'apps/server/dist/main.js'],
  ['Server migrations', 'apps/server/dist/migrations/001_init.sql'],
];
const globs = [
  ['Extension ZIP', 'artifacts', /^stagehand-extension-.*\.zip$/],
  ['Even Hub package (.ehpk)', 'artifacts', /\.ehpk$/],
];
let ok = true;
for (const [label, rel] of checks) {
  const p = join(root, rel);
  const size = existsSync(p) ? statSync(p).size : -1;
  const pass = size > 0;
  ok &&= pass;
  console.log(`${pass ? 'OK  ' : 'FAIL'} ${label}: ${rel}${pass ? ` (${size} bytes)` : ' missing/empty'}`);
}
for (const [label, dir, re] of globs) {
  const d = join(root, dir);
  const files = existsSync(d) ? readdirSync(d).filter((f) => re.test(f)) : [];
  const sized = files.map((f) => [f, statSync(join(d, f)).size]).filter(([, s]) => s > 0);
  const pass = sized.length > 0;
  ok &&= pass;
  console.log(`${pass ? 'OK  ' : 'FAIL'} ${label}: ${pass ? sized.map(([f, s]) => `${dir}/${f} (${s} bytes)`).join(', ') : `${dir}/${re} missing`}`);
}
process.exit(ok ? 0 : 1);
