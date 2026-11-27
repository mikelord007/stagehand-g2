#!/usr/bin/env node
/* global process, console, URL */
/**
 * Build the Even Hub plugin package (.ehpk).
 *
 *   STAGEHAND_PLUGIN_SERVER_URL=https://stagehand.example.com npm run package -w apps/hub
 *
 * 1. vite build → build/plugin/ with VITE_DEFAULT_SERVER_URL baked in (relative asset paths).
 * 2. write a manifest whose network whitelist is exactly that server's origin.
 * 3. run the official CLI: evenhub pack <manifest> build/plugin -o artifacts/stagehand-<version>.ehpk --sdk-ver 0.0.16
 *
 * Never logs in, creates, uploads or publishes anything.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, '..');
const repoRoot = resolve(appDir, '../..');
const outDir = join(appDir, 'build', 'plugin');
const manifestDir = join(appDir, '.plugin');
const artifactsDir = join(repoRoot, 'artifacts');
const SDK_VERSION = '0.0.16';
const PLACEHOLDER = 'http://192.168.1.100:8787';

function fail(msg) {
  console.error(`\n[pack] ERROR: ${msg}\n`);
  process.exit(1);
}

function run(cmd, args, env = {}) {
  console.log(`[pack] $ ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd: appDir, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, ...env } });
  if (r.status !== 0) fail(`${cmd} exited with ${r.status}`);
}

const raw = (process.env.STAGEHAND_PLUGIN_SERVER_URL || '').trim();
let serverUrl = raw || PLACEHOLDER;
let origin;
try {
  const u = new URL(serverUrl);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
  origin = u.origin;
  serverUrl = `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
} catch {
  fail(`STAGEHAND_PLUGIN_SERVER_URL is not a valid http(s) URL: ${raw}`);
}
if (!raw) {
  const bar = '!'.repeat(78);
  console.warn(`\n${bar}\n[pack] WARNING: STAGEHAND_PLUGIN_SERVER_URL is not set.`);
  console.warn(`[pack] Using the placeholder ${PLACEHOLDER} as the default server and network whitelist.`);
  console.warn('[pack] The phone will NOT reach your server unless that is really its address.');
  console.warn('[pack] Rebuild with e.g. STAGEHAND_PLUGIN_SERVER_URL=http://<your-LAN-IP>:8787 or an HTTPS tunnel URL.');
  console.warn(`${bar}\n`);
}

const base = JSON.parse(readFileSync(join(appDir, 'app.json'), 'utf8'));
const pkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8'));
const version = base.version || pkg.version;

// --- validate manifest rules we know about
if (!/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/.test(base.package_id)) fail(`invalid package_id ${base.package_id}`);
if (base.name.length > 20 || /even/i.test(base.name)) fail('name must be ≤20 chars and must not contain "Even"');
const forbidden = (base.permissions || []).filter((p) => /micro|camera|location/i.test(p.name));
if (forbidden.length) fail('manifest must not request microphone/camera/location');

// --- 1. build
rmSync(outDir, { recursive: true, force: true });
run('npx', ['vite', 'build', '--outDir', outDir, '--emptyOutDir', '--base', './'], { VITE_DEFAULT_SERVER_URL: serverUrl });
if (!existsSync(join(outDir, 'index.html'))) fail('vite build did not produce build/plugin/index.html');

// --- 2. manifest with the network whitelist set to the server origin
const manifest = {
  ...base,
  version,
  permissions: [
    {
      name: 'network',
      desc: 'Connects to your Stagehand server to receive workshop alerts and timer state.',
      whitelist: [origin],
    },
  ],
};
mkdirSync(manifestDir, { recursive: true });
const manifestPath = join(manifestDir, 'app.json');
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
// Also keep a copy next to the build for reference (build/plugin/app.json).
writeFileSync(join(outDir, 'app.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`[pack] manifest → ${manifestPath} (whitelist: ${origin})`);

// --- 3. official CLI
mkdirSync(artifactsDir, { recursive: true });
const out = join(artifactsDir, `stagehand-${version}.ehpk`);
rmSync(out, { force: true });
run('npx', ['evenhub', 'pack', manifestPath, outDir, '-o', out, '--sdk-ver', SDK_VERSION]);
if (!existsSync(out) || statSync(out).size === 0) fail(`package missing or empty: ${out}`);
console.log(`\n[pack] OK → ${out} (${statSync(out).size} bytes), default server ${serverUrl}`);
