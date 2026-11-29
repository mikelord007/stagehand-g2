/**
 * End-to-end smoke test of the hub client against a RUNNING Stagehand server
 * (no browser): setup-code sign-in → workshop → a second device by code →
 * live socket that follows the active workshop → glasses controller with a
 * recording fake bridge → chat via the extension ingestion API → tap Acknowledge.
 *
 *   npx tsx apps/hub/scripts/smoke-e2e.ts --server http://localhost:8787 --code <SETUP-CODE>
 *
 * The bridge here is a FAKE that records SDK calls; this verifies the client
 * logic and server contract, not real glasses rendering.
 */
import type { EvenHubEvent } from '@evenrealities/even_hub_sdk';
import { ApiClient } from '../src/api/client';
import { startSdkGlasses } from '../src/glasses/runtime';
import type { BridgeLike } from '../src/glasses/sdkRenderer';
import { Hub } from '../src/store/hub';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ''), process.argv[i + 1] ?? '');
const server = args.get('server') ?? 'http://localhost:8787';
const code = args.get('code');
if (!code) throw new Error('--code <setup code> is required (npm run bootstrap prints one)');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => T | null | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const ok = (msg: string) => console.log(`  ok  ${msg}`);

class RecordingBridge implements BridgeLike {
  calls: string[] = [];
  listeners = new Set<(e: EvenHubEvent) => void>();
  async createStartUpPageContainer() {
    this.calls.push('create');
    return 0;
  }
  async rebuildPageContainer() {
    this.calls.push('rebuild');
    return true;
  }
  async textContainerUpgrade() {
    this.calls.push('upgrade');
    return true;
  }
  async shutDownPageContainer(mode?: number) {
    this.calls.push(`shutdown(${mode})`);
    return true;
  }
  onEvenHubEvent(cb: (e: EvenHubEvent) => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  emit(e: Record<string, unknown>) {
    for (const l of this.listeners) l(e as EvenHubEvent);
  }
}

const anon = new ApiClient({ baseUrl: server });
const health = await anon.health();
ok(`health ${health.version} ai=${health.ai?.mode}`);
const login = await anon.setupCode(code, 'Smoke computer');
const owner = new ApiClient({ baseUrl: server, token: login.token });
const me = await owner.me();
if (me.role !== 'app' || me.clientId !== login.clientId) throw new Error(`unexpected /api/me: ${JSON.stringify(me)}`);
ok(`signed in with the setup code (device ${login.clientId})`);
const ws = await owner.createWorkshop({
  title: 'Smoke test',
  totalDurationSec: 360,
  sections: [
    { id: 'sec_a', title: 'Intro', plannedSec: 120, cue: 'Say hi' },
    { id: 'sec_b', title: 'Build', plannedSec: 120, cue: '' },
    { id: 'sec_c', title: 'Q&A', plannedSec: 120, cue: '' },
  ],
});
ok(`workshop ${ws.workshop.id}, session ${ws.currentSession?.id}`);
const pc = await owner.createPairingCode('plugin');
const paired = await anon.pair(pc.code, 'Smoke phone', 'plugin');
ok(`second device signed in by code (${paired.clientId})`);

// No workshop in the stored config: the app follows the account's active one.
const hub = new Hub({
  config: { serverUrl: server, token: paired.token, clientId: paired.clientId, email: null, workshopId: null, workshopTitle: null, onboarded: true },
  persist: () => undefined,
});
hub.start();
await until('live socket', () => hub.state.live === 'open');
await until('snapshot', () => hub.state.snapshot);
if (hub.state.config.workshopId !== ws.workshop.id) {
  throw new Error(`the app follows “${hub.state.config.workshopTitle}”, not the new workshop: another run is live on this server. Use a server without a running workshop.`);
}
ok(`live socket open, snapshot seq ${hub.state.snapshot!.seq}, offset ${Math.round(hub.state.clockOffset)} ms`);

const bridge = new RecordingBridge();
const rt = await startSdkGlasses(hub, bridge, 1000);
await until('first render', () => bridge.calls.includes('create'));
ok(`glasses first render: ${bridge.calls.join(',')}`);

await hub.act({ type: 'start' });
await until('running', () => hub.state.snapshot?.session.status === 'running');
ok('session started');
await sleep(2200);
const ticks = bridge.calls.slice(1);
ok(`after ticks: ${ticks.join(',')}`);

const snap = await owner.snapshot(hub.state.snapshot!.session.id);
const plugin = snap.status.plugins.find((p) => p.clientId === paired.clientId);
if (!plugin?.glasses || plugin.glasses.renderMode !== 'sdk' || plugin.glasses.lastRenderOk !== true) {
  throw new Error(`server did not record the glasses report: ${JSON.stringify(plugin)}`);
}
ok(`server recorded client_status: ${JSON.stringify(plugin.glasses)}`);

const ec = await owner.createPairingCode('extension');
const ext = await anon.pair(ec.code, 'Smoke extension', 'extension');
const sentAt = Date.now();
const ingest = await fetch(`${server}/api/ingest/batch`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${ext.token}` },
  body: JSON.stringify({
    captureId: 'smoke-capture',
    sentAt,
    messages: [
      ['Test student A', 'no sound'],
      ['Test student B', "can't hear you"],
      ['Test student C', 'audio gone'],
    ].map(([authorName, text], i) => ({ sourceKey: `smoke:${i}`, nativeId: null, platform: 'meet', originalTimestamp: null, observedAt: sentAt, authorName, authorId: null, identityQuality: 'display_name', text, scope: 'everyone' })),
  }),
});
if (!ingest.ok) throw new Error(`ingest failed: ${ingest.status} ${await ingest.text()}`);
ok('3 test chat messages ingested via the extension API');
const focusId = await until('focus alert', () => hub.state.snapshot?.focusAlertId, 30_000);
await until('alert page', () => rt.controller.viewState.page === 'alert');
const page = rt.controller.ui.get().page!;
ok(`glasses alert page: "${page.header}" / menu ${page.menu.map((m) => m.label).join('|')}`);

bridge.emit({ listEvent: { containerID: 4, containerName: 'menu', currentSelectItemName: 'Acknowledge' } });
await until('acknowledged', () => hub.state.snapshot?.alerts.find((a) => a.id === focusId)?.status === 'acknowledged');
ok(`tap → ack_alert → alert ${focusId} acknowledged; glasses back on ${rt.controller.viewState.page}`);

bridge.emit({ sysEvent: { eventType: 3 } });
await until('exit dialog', () => bridge.calls.includes('shutdown(1)'));
ok('double-tap on home → shutDownPageContainer(1)');

rt.dispose();
hub.stop();
await owner.deleteWorkshop(ws.workshop.id);
ok('cleaned up');
console.log('SMOKE PASSED');
process.exit(0);
