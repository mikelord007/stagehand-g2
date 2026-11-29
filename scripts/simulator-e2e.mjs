// End-to-end run against the OFFICIAL Even Hub simulator (not a browser drawing):
//   server (tsx) → hub dev server (vite) → evenhub-simulator --automation-port
// Pairs the plugin through URL params, injects chat through the real extension ingestion API
// (test author names prefixed "Test "), and drives glasses input through the simulator's automation API.
// Screenshots of the simulated G2 framebuffer land in docs/screenshots/.
//
//   node scripts/simulator-e2e.mjs
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const SERVER_PORT = Number(process.env.SIM_E2E_SERVER_PORT ?? 8796);
const HUB_PORT = Number(process.env.SIM_E2E_HUB_PORT ?? 5183);
const AUTO_PORT = Number(process.env.SIM_E2E_AUTO_PORT ?? 9897);
const SERVER = `http://127.0.0.1:${SERVER_PORT}`;
const AUTO = `http://127.0.0.1:${AUTO_PORT}`;
const SHOTS = join(ROOT, 'docs', 'screenshots');
mkdirSync(SHOTS, { recursive: true });
const dbFile = join(tmpdir(), `stagehand-sim-${Date.now()}.sqlite`);
const results = { startedAt: new Date().toISOString(), steps: [] };
const procs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (step, data = {}) => {
  results.steps.push({ step, at: new Date().toISOString(), ...data });
  console.log(`[sim-e2e] ${step}`, JSON.stringify(data));
};

function run(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { cwd: opts.cwd ?? ROOT, shell: process.platform === 'win32', env: { ...process.env, ...opts.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => opts.onOut?.(d.toString()));
  p.stderr.on('data', (d) => opts.onOut?.(d.toString()));
  procs.push(p);
  return p;
}
async function killTree(p) {
  if (process.platform !== 'win32') return void p.kill('SIGTERM');
  await new Promise((r) => spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { shell: true }).on('exit', r));
}
async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* retry */
    }
    await sleep(300);
  }
  throw new Error(`timeout: ${label}`);
}
async function api(method, path, token, body) {
  const r = await fetch(SERVER + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
async function shot(name) {
  const r = await fetch(`${AUTO}/api/screenshot/glasses`);
  const buf = Buffer.from(await r.arrayBuffer());
  writeFileSync(join(SHOTS, `${name}.png`), buf);
  log('screenshot', { name, bytes: buf.length });
}
async function input(action) {
  const r = await fetch(`${AUTO}/api/input`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }) });
  log('input', { action, status: r.status });
}
async function consoleLogs() {
  const r = await fetch(`${AUTO}/api/console`);
  return r.json();
}
let n = 0;
async function ingest(extToken, author, text) {
  const now = Date.now();
  return api('POST', '/api/ingest/batch', extToken, {
    captureId: 'sim-e2e-capture',
    sentAt: now,
    messages: [{ sourceKey: `sim:${n++}`, nativeId: null, platform: 'meet', originalTimestamp: null, observedAt: now, authorName: `Test ${author}`, authorId: null, identityQuality: 'display_name', text, scope: 'everyone' }],
  });
}
const snapshot = (owner, sid) => api('GET', `/api/sessions/${sid}/snapshot`, owner);
const action = (owner, sid, body) => api('POST', `/api/sessions/${sid}/actions`, owner, { clientActionId: `sim-${Date.now()}-${Math.random()}`, ...body });

async function main() {
  const env = { STAGEHAND_DB_FILE: dbFile, STAGEHAND_PORT: String(SERVER_PORT), STAGEHAND_LOG_LEVEL: 'warn', STAGEHAND_AI_PROVIDER: process.env.ANTHROPIC_API_KEY ? 'anthropic' : 'none' };
  const startServer = () => run('npx', ['tsx', 'apps/server/src/main.ts'], { env, onOut: (s) => process.env.DEBUG && process.stdout.write('[server] ' + s) });
  const serverProc = startServer();
  await waitFor(() => fetch(SERVER + '/api/health').then((r) => r.ok), 30000, 'server health');
  log('server up', { url: SERVER });

  const codeOut = await new Promise((resolve) => {
    let out = '';
    const p = run('npx', ['tsx', 'apps/server/src/cli/bootstrap.ts'], { env, onOut: (s) => (out += s) });
    p.on('exit', () => resolve(out));
  });
  const code = /^\s{4}([A-Z0-9-]+)\s*$/m.exec(codeOut)?.[1];
  const owner = (await api('POST', '/api/auth/owner-login', null, { code })).token;
  const ws = await api('POST', '/api/workshops', owner, {
    title: 'Simulator test workshop',
    totalDurationSec: 1800,
    sections: [
      { id: 'a1', title: 'Introduction', plannedSec: 600, cue: '' },
      { id: 'a2', title: 'Installing Vercel', plannedSec: 600, cue: '' },
      { id: 'a3', title: 'Deploying the API', plannedSec: 600, cue: '' },
    ],
  });
  const wid = ws.workshop.id;
  const sid = ws.currentSession.id;
  const pluginCode = (await api('POST', `/api/workshops/${wid}/pairing-codes`, owner, { kind: 'plugin' })).code;
  const extCode = (await api('POST', `/api/workshops/${wid}/pairing-codes`, owner, { kind: 'extension' })).code;
  const extToken = (await api('POST', '/api/pair', null, { code: extCode, kind: 'extension', label: 'sim-e2e (test chat)' })).token;
  log('workshop + pairing codes', { wid, sid });
  // Capture-health heartbeat exactly as the extension sends it (scripted test capture), repeated every 10 s.
  const heartbeat = () =>
    api('POST', '/api/ingest/heartbeat', extToken, { captureId: 'sim-e2e-capture', sentAt: Date.now(), platform: 'meet', state: 'capturing', detail: 'scripted test capture (sim-e2e)', lastMessageObservedAt: null, bufferedCount: 0, droppedCount: 0, skippedPrivate: 0, skippedAmbiguous: 0 }).catch(() => {});
  await heartbeat();
  const hbTimer = setInterval(heartbeat, 10000);
  procs.push({ pid: null, kill: () => clearInterval(hbTimer) });

  run('npx', ['vite', '--host', '127.0.0.1', '--port', String(HUB_PORT), '--strictPort'], { cwd: join(ROOT, 'apps', 'hub'), onOut: (s) => process.env.DEBUG && process.stdout.write('[hub] ' + s) });
  await waitFor(() => fetch(`http://127.0.0.1:${HUB_PORT}/`).then((r) => r.ok), 60000, 'hub dev server');
  const url = `http://127.0.0.1:${HUB_PORT}/?server=${encodeURIComponent(SERVER)}&pair=${encodeURIComponent(pluginCode)}`;
  run('node', ['node_modules/@evenrealities/evenhub-simulator/bin/index.js', `"${url}"`, '--automation-port', String(AUTO_PORT)], { onOut: (s) => process.env.DEBUG && process.stdout.write('[sim] ' + s) });
  await waitFor(() => fetch(`${AUTO}/api/ping`).then((r) => r.ok), 60000, 'simulator automation port');
  log('simulator up', { url });

  // Wait until the plugin connected and reported an SDK render.
  const s0 = await waitFor(async () => {
    const s = await snapshot(owner, sid);
    return s.status.plugins.find((p) => p.connected && p.glasses?.renderMode === 'sdk') ? s : null;
  }, 45000, 'plugin connected with sdk render');
  log('plugin connected', { glasses: s0.status.plugins[0].glasses });
  await sleep(1500);
  await shot('01-home-ready');

  await action(owner, sid, { type: 'start' });
  await sleep(2500);
  await shot('02-home-running');

  const t0 = Date.now();
  await ingest(extToken, 'Ana', 'no sound');
  await ingest(extToken, 'Ben', "can't hear you");
  await ingest(extToken, 'Chloe', 'audio gone');
  const s1 = await waitFor(async () => {
    const s = await snapshot(owner, sid);
    const rendered = s.status.plugins.some((p) => p.glasses?.lastRenderedAlertId && p.glasses.lastRenderedAlertId === s.focusAlertId && p.glasses.lastRenderOk);
    return rendered ? s : null;
  }, 15000, 'alert rendered on simulator');
  log('alert rendered via SDK (reported by plugin)', { msSinceFirstMessage: Date.now() - t0, alert: s1.alerts.find((a) => a.id === s1.focusAlertId)?.body });
  await sleep(800);
  await shot('03-alert-audio');

  // First list item is "Acknowledge": tap.
  await input('click');
  const s2 = await waitFor(async () => {
    const s = await snapshot(owner, sid);
    return s.alerts.find((a) => a.id === s1.focusAlertId)?.status === 'acknowledged' ? s : null;
  }, 10000, 'alert acknowledged from glasses input');
  log('acknowledged via simulator tap', { focusAfter: s2.focusAlertId });
  await sleep(1000);
  await shot('04-home-after-ack');

  // Blocker → save as question via list navigation (down to "Save question", tap).
  for (const [a, t] of [['Eli', 'deploy fails with 403 forbidden'], ['Fay', 'I get a 403 error when I run the deploy command'], ['Hana', 'stuck on the deploy step, 403 forbidden here too']]) await ingest(extToken, a, t);
  const s3 = await waitFor(async () => {
    const s = await snapshot(owner, sid);
    const f = s.alerts.find((a) => a.id === s.focusAlertId);
    return f?.category === 'shared_blocker' && s.status.plugins.some((p) => p.glasses?.lastRenderedAlertId === f.id) ? s : null;
  }, 20000, 'blocker rendered');
  await sleep(800);
  await shot('05-alert-blocker');
  await input('down');
  await sleep(400);
  await input('click');
  const s4 = await waitFor(async () => {
    const s = await snapshot(owner, sid);
    return s.savedQuestions.length > 0 ? s : null;
  }, 10000, 'question saved from glasses');
  log('saved question via simulator', { text: s4.savedQuestions[0].text, alertStatus: s4.alerts.find((a) => a.id === s3.focusAlertId)?.status });
  await sleep(800);
  await shot('06-home-with-question');

  // Agenda: the first row is the item coming up; a tap on the glasses moves on.
  await input('click');
  const sAg = await waitFor(async () => {
    const s = await snapshot(owner, sid);
    return s.session.timer.currentSectionIndex === 1 ? s : null;
  }, 10000, 'agenda advanced from the glasses');
  log('agenda advanced via simulator tap', { index: sAg.session.timer.currentSectionIndex });
  await sleep(1200);
  await shot('06b-agenda-next');

  // Paused from the phone: the glasses say so, with a Resume action.
  await action(owner, sid, { type: 'pause' });
  await sleep(1500);
  await shot('07-home-paused');
  await action(owner, sid, { type: 'resume' });
  await sleep(800);

  // Reconnect: stop the server process (every live socket drops), restart it on the same database,
  // then send a new complaint. The plugin must reconnect, fetch a fresh snapshot and render it.
  await killTree(serverProc);
  await waitFor(() => fetch(SERVER + '/api/health').then(() => false, () => true), 15000, 'server stopped');
  await sleep(1200);
  await shot('08-during-disconnect');
  startServer(); // tracked in procs, stopped at the end
  await waitFor(() => fetch(SERVER + '/api/health').then((r) => r.ok), 30000, 'server restarted');
  log('server restarted on the same database');
  await ingest(extToken, 'Ana', 'your screen share froze');
  await ingest(extToken, 'Ben', 'screen is frozen for me too');
  const s5 = await waitFor(async () => {
    const s = await snapshot(owner, sid);
    const f = s.alerts.find((a) => a.id === s.focusAlertId);
    return f?.title === 'Screen share issue' && s.status.plugins.some((p) => p.connected && p.glasses?.lastRenderedAlertId === f.id) ? s : null;
  }, 30000, 'reconnected and rendered screen-share alert');
  log('reconnected after server restart and rendered new alert', { focus: s5.focusAlertId });
  await sleep(800);
  await shot('09-after-reconnect-alert');

  // Back to home with double tap (non-root → back), then double tap on root → system exit dialog.
  await input('double_click');
  await sleep(1200);
  await shot('10-home-after-back');
  await input('double_click');
  await sleep(1500);
  await shot('11-root-double-tap-exit-dialog');

  const logs = await consoleLogs();
  const errors = (logs.entries ?? []).filter((e) => /error/i.test(e.level ?? '') || /uncaught|unhandled/i.test(e.message ?? ''));
  log('simulator console', { total: logs.total, errors: errors.slice(0, 10) });
  const metrics = await api('GET', `/api/sessions/${sid}/metrics`, owner);
  log('metrics', metrics);
  results.ok = true;
}

main()
  .catch(async (e) => {
    results.ok = false;
    results.error = String(e?.stack ?? e);
    console.error(e);
    try {
      results.simulatorConsole = (await consoleLogs()).entries?.slice(-40);
      const wv = await fetch(`${AUTO}/api/screenshot/webview`);
      writeFileSync(join(SHOTS, 'failure-webview.png'), Buffer.from(await wv.arrayBuffer()));
      await shot('failure-glasses');
    } catch {
      /* simulator not reachable */
    }
  })
  .finally(async () => {
    results.finishedAt = new Date().toISOString();
    writeFileSync(join(ROOT, 'docs', 'simulator-run.json'), JSON.stringify(results, null, 2));
    for (const p of procs) {
      try {
        if (!p.pid) {
          p.kill();
          continue;
        }
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { shell: true });
        else p.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }
    await sleep(1500);
    try {
      rmSync(dbFile, { force: true });
    } catch {
      /* ignore */
    }
    process.exit(results.ok ? 0 : 1);
  });
