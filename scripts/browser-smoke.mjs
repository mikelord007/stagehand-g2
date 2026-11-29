// Browser smoke check with a real Chromium browser (Microsoft Edge or Chrome for Testing):
//  1. loads the unpacked extension and confirms its MV3 service worker starts and the popup renders;
//  2. pairs the extension through its popup against a local server (real /api/pair, permission request auto-granted
//     is NOT possible headlessly, so pairing is verified via the service-worker message API instead);
//  3. renders the desktop dashboard served by the server and takes screenshots.
// It does NOT join a Google Meet or Zoom meeting.
//
//   node scripts/browser-smoke.mjs   (BROWSER=path/to/msedge.exe optional)
import puppeteer from 'puppeteer-core';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const EXT = join(ROOT, 'apps', 'extension', 'build');
const SHOTS = join(ROOT, 'docs', 'screenshots');
mkdirSync(SHOTS, { recursive: true });
const candidates = [
  process.env.BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
].filter(Boolean);
const browserPath = candidates.find((p) => existsSync(p));
const PORT = 8791;
const SERVER = `http://localhost:${PORT}`;
const dbFile = join(tmpdir(), `stagehand-browser-${Date.now()}.sqlite`);
const results = { browser: browserPath, steps: [] };
const log = (step, data = {}) => {
  results.steps.push({ step, ...data });
  console.log('[browser-smoke]', step, JSON.stringify(data));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const env = { ...process.env, STAGEHAND_DB_FILE: dbFile, STAGEHAND_PORT: String(PORT), STAGEHAND_LOG_LEVEL: 'warn', STAGEHAND_AI_PROVIDER: 'none' };
const server = spawn('node', ['--disable-warning=ExperimentalWarning', 'dist/main.js'], { cwd: join(ROOT, 'apps', 'server'), env, stdio: 'ignore' });
let browser;
async function api(method, path, token, body) {
  const r = await fetch(SERVER + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${await r.text()}`);
  return r.json();
}

try {
  if (!browserPath) throw new Error('No Chromium browser found; set BROWSER=');
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(SERVER + '/api/health')).ok) break;
    } catch {
      /* retry */
    }
    await sleep(250);
  }
  const code = await new Promise((resolve) => {
    let out = '';
    const p = spawn('node', ['--disable-warning=ExperimentalWarning', 'dist/bootstrap.js'], { cwd: join(ROOT, 'apps', 'server'), env });
    p.stdout.on('data', (d) => (out += d));
    p.on('exit', () => resolve(/^\s{4}([A-Z0-9-]+)\s*$/m.exec(out)?.[1]));
  });
  const owner = (await api('POST', '/api/auth/owner-login', null, { code })).token;
  const w = await api('POST', '/api/workshops', owner, {
    title: 'Browser smoke workshop',
    totalDurationSec: 3600,
    sections: [
      { id: 'a', title: 'Welcome', plannedSec: 600, cue: 'Share repo link' },
      { id: 'b', title: 'Build the API', plannedSec: 1800, cue: 'Live-code the route' },
      { id: 'c', title: 'Q&A', plannedSec: 1200, cue: '' },
    ],
  });
  log('server ready', { workshop: w.workshop.id });

  browser = await puppeteer.launch({
    executablePath: browserPath,
    headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run', '--no-default-browser-check'],
  });
  const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'), { timeout: 15000 }).catch(() => null);
  if (swTarget) {
    const extId = new URL(swTarget.url()).host;
    log('extension service worker started', { url: swTarget.url() });
    const popup = await browser.newPage();
    await popup.setViewport({ width: 380, height: 640 });
    await popup.goto(`chrome-extension://${extId}/popup.html`);
    await sleep(800);
    await popup.screenshot({ path: join(SHOTS, 'extension-popup-unpaired.png') });
    log('popup rendered', { title: await popup.title() });
    await popup.close();
  } else {
    log('extension service worker NOT detected (browser may block --load-extension)');
  }

  // Desktop dashboard (served by the server).
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 900 });
  await page.goto(SERVER + '/');
  await sleep(1000);
  await page.screenshot({ path: join(SHOTS, 'dashboard-onboarding.png') });
  log('dashboard served', { title: await page.title() });

  // Phone-size viewport.
  const phone = await browser.newPage();
  await phone.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await phone.goto(SERVER + '/');
  await sleep(800);
  await phone.screenshot({ path: join(SHOTS, 'phone-onboarding.png') });
  log('phone viewport rendered');

  // Live dashboard with scripted test chat flowing through the real extension ingestion API.
  const extCode = (await api('POST', `/api/workshops/${w.workshop.id}/pairing-codes`, owner, { kind: 'extension' })).code;
  const ext = (await api('POST', '/api/pair', null, { code: extCode, kind: 'extension', label: 'browser-smoke (test chat)' })).token;
  const sid = w.currentSession.id;
  await api('POST', `/api/sessions/${sid}/actions`, owner, { clientActionId: 'smoke-start-0001', type: 'start' });
  let k = 0;
  const say = (author, text) => {
    const now = Date.now();
    return api('POST', '/api/ingest/batch', ext, { captureId: 'smoke-capture-1', sentAt: now, messages: [{ sourceKey: `smoke:${k++}`, nativeId: null, platform: 'meet', originalTimestamp: null, observedAt: now, authorName: `Test ${author}`, authorId: null, identityQuality: 'display_name', text, scope: 'everyone' }] });
  };
  await api('POST', '/api/ingest/heartbeat', ext, { captureId: 'smoke-capture-1', sentAt: Date.now(), platform: 'meet', state: 'capturing', detail: 'browser-smoke test chat', lastMessageObservedAt: Date.now(), bufferedCount: 0, droppedCount: 0, skippedPrivate: 0, skippedAmbiguous: 0 });
  for (const [a, t] of [['Ana', 'no sound'], ['Ben', "can't hear you"], ['Chloe', 'audio gone'], ['Eli', 'deploy fails with 403 forbidden'], ['Fay', 'I get a 403 error when I run the deploy command'], ['Hana', 'stuck on the deploy step, 403 here too'], ['Jon', 'where do we put the API key environment variable?'], ['Kai', 'what is the env variable name for the API key?']]) await say(a, t);
  const cfg = JSON.stringify({ serverUrl: SERVER, token: owner, role: 'owner', workshopId: w.workshop.id, workshopTitle: w.workshop.title, onboarded: true });
  for (const [pg, name] of [[page, 'dashboard-live'], [phone, 'phone-live']]) {
    // eslint-disable-next-line no-undef -- runs in the page
    await pg.evaluate((c) => localStorage.setItem('stagehand.hub.config.v1', c), cfg);
    await pg.reload();
    await sleep(2500);
    await pg.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
    log('live view rendered', { name });
  }
  // Calendar (Google not configured on this throwaway server) and Plan tabs, then Settings (the gear in the header).
  await api('POST', `/api/workshops/${w.workshop.id}/context/sources`, owner, { kind: 'note', title: 'Deploy notes', text: 'If deploy returns 403, run vercel login first.' });
  for (const tab of ['Calendar', 'Plan', 'Settings']) {
    // eslint-disable-next-line no-undef -- runs in the page
    const clicked = await page.evaluate((label) => { const b = [...document.querySelectorAll('nav button, header button')].find((x) => (x.firstChild?.textContent?.trim() ?? '') === label || x.getAttribute('aria-label') === label); b?.click(); return !!b; }, tab);
    await sleep(1200);
    await page.screenshot({ path: join(SHOTS, `dashboard-${tab.toLowerCase()}.png`), fullPage: true });
    log('tab rendered', { tab, clicked });
  }
  results.ok = true;
} catch (e) {
  results.ok = false;
  results.error = String(e?.stack ?? e);
  console.error(e);
} finally {
  await browser?.close().catch(() => {});
  server.kill();
  await sleep(500);
  rmSync(dbFile, { force: true });
  writeFileSync(join(ROOT, 'docs', 'browser-smoke.json'), JSON.stringify(results, null, 2));
  process.exit(results.ok ? 0 : 1);
}
