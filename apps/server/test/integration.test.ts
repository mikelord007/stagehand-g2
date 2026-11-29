import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import type { ServerToClient, Snapshot } from '@stagehand/shared';
import { computeTimer } from '@stagehand/shared';
import { openAlerts, setup, type Ctx } from './helpers.js';
import { openDb } from '../src/db.js';

let ctx: Ctx | null = null;
const cleanups: (() => void)[] = [];
afterEach(async () => {
  await ctx?.close();
  ctx = null;
  for (const c of cleanups.splice(0)) c();
});

async function connect(c: Ctx, token: string) {
  if (!c.app.fastify.server.listening) await c.app.fastify.listen({ port: 0, host: '127.0.0.1' });
  const { port } = c.app.fastify.server.address() as { port: number };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const frames: ServerToClient[] = [];
  const waiters: { pred: (s: Snapshot) => boolean; resolve: (s: Snapshot) => void }[] = [];
  ws.on('message', (raw) => {
    const f = JSON.parse(raw.toString()) as ServerToClient;
    frames.push(f);
    if (f.type === 'snapshot') {
      for (const w of [...waiters]) if (w.pred(f.snapshot)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(f.snapshot);
      }
    }
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', token, workshopId: c.workshop.workshop.id, clientTime: Date.now() }));
  const until = (pred: (s: Snapshot) => boolean, ms = 3000) =>
    new Promise<Snapshot>((resolve, reject) => {
      const last = [...frames].reverse().find((f) => f.type === 'snapshot') as { snapshot: Snapshot } | undefined;
      if (last && pred(last.snapshot)) return resolve(last.snapshot);
      const t = setTimeout(() => reject(new Error('timeout waiting for snapshot')), ms);
      waiters.push({ pred, resolve: (s) => (clearTimeout(t), resolve(s)) });
    });
  cleanups.push(() => ws.close());
  return { ws, frames, until };
}

describe('end to end', () => {
  it('ingestion → classification → live delivery → acknowledgement → persisted state', async () => {
    ctx = await setup();
    const phone = await connect(ctx, ctx.pluginToken);
    const desk = await connect(ctx, ctx.owner);
    await phone.until(() => true);
    expect(phone.frames[0]).toMatchObject({ type: 'ready', kind: 'plugin' });

    await ctx.ingest([{ author: 'Ana', text: 'no sound' }, { author: 'Ben', text: "can't hear you" }]);
    const s1 = await phone.until((s) => s.focusAlertId !== null);
    const alert = s1.alerts.find((a) => a.id === s1.focusAlertId)!;
    expect(alert.title).toBe('Audio issue');
    // Plugin acknowledges from the glasses; the desktop sees it.
    const r = await ctx.action({ type: 'ack_alert', alertId: alert.id }, ctx.pluginToken);
    expect(r.status).toBe(200);
    const s2 = await desk.until((s) => s.alerts.find((a) => a.id === alert.id)?.status === 'acknowledged');
    expect(s2.focusAlertId).toBeNull();
    // Persisted: a fresh HTTP snapshot agrees.
    expect((await ctx.snapshot()).alerts.find((a) => a.id === alert.id)!.status).toBe('acknowledged');
  });

  it('plugin status reports reach the dashboard and render latency is measured', async () => {
    ctx = await setup();
    const phone = await connect(ctx, ctx.pluginToken);
    await phone.until(() => true);
    await ctx.ingest([{ author: 'Ana', text: 'no sound' }, { author: 'Ben', text: 'no sound' }]);
    const s = await phone.until((x) => x.focusAlertId !== null);
    phone.ws.send(
      JSON.stringify({
        type: 'client_status',
        glasses: { renderMode: 'sdk', bridge: true, connectType: 'connected', model: 'g2', batteryLevel: 80, isWearing: true, lastRenderAt: Date.now(), lastRenderOk: true, lastRenderedAlertId: s.focusAlertId },
      }),
    );
    const s2 = await phone.until((x) => x.status.plugins.some((p) => p.glasses?.renderMode === 'sdk'));
    expect(s2.status.plugins[0]!.connected).toBe(true);
    const m = (await ctx.app.fastify.inject({ url: `/api/sessions/${ctx.sessionId}/metrics`, headers: { authorization: `Bearer ${ctx.owner}` } })).json();
    expect(m.captureToAlert.count).toBe(1);
    expect(m.alertToRenderSdk.count).toBe(1);
  });

  it('revoking a plugin closes its live stream', async () => {
    ctx = await setup();
    const phone = await connect(ctx, ctx.pluginToken);
    await phone.until(() => true);
    const clients = (await ctx.app.fastify.inject({ url: `/api/workshops/${ctx.workshop.workshop.id}/clients`, headers: { authorization: `Bearer ${ctx.owner}` } })).json() as { id: string; kind: string }[];
    const closed = new Promise<number>((r) => phone.ws.on('close', (code) => r(code)));
    await ctx.app.fastify.inject({ method: 'POST', url: `/api/clients/${clients.find((c) => c.kind === 'plugin')!.id}/revoke`, headers: { authorization: `Bearer ${ctx.owner}` } });
    expect(await closed).toBe(4401);
  });

  it('deduplicates duplicate delivery and retries but keeps genuine repeats', async () => {
    ctx = await setup();
    const a = await ctx.ingest([{ author: 'Ana', text: 'hello', key: 'same-key' }]);
    const b = await ctx.ingest([{ author: 'Ana', text: 'hello', key: 'same-key' }]);
    const c = await ctx.ingest([{ author: 'Ana', text: 'hello', key: 'other-key' }]);
    expect([a.accepted, b.accepted, b.duplicates, c.accepted]).toEqual([1, 0, 1, 1]);
    expect((await ctx.snapshot()).messageCount).toBe(2);
  });

  it('session isolation: a new run does not see the previous run’s chat', async () => {
    ctx = await setup();
    await ctx.ingest([{ author: 'Ana', text: 'no sound' }, { author: 'Ben', text: 'no sound' }]);
    const r = await ctx.app.fastify.inject({ method: 'POST', url: `/api/workshops/${ctx.workshop.workshop.id}/sessions`, headers: { authorization: `Bearer ${ctx.owner}` }, payload: {} });
    const newId = r.json().id as string;
    const snap = (await ctx.app.fastify.inject({ url: `/api/sessions/${newId}/snapshot`, headers: { authorization: `Bearer ${ctx.owner}` } })).json() as Snapshot;
    expect(snap.alerts).toHaveLength(0);
    expect(snap.messageCount).toBe(0);
    const old = await ctx.snapshot();
    expect(old.session.status).toBe('ended');
  });

  it('actions are idempotent by clientActionId', async () => {
    ctx = await setup();
    const body = { clientActionId: 'act-fixed-0001', type: 'extend_workshop', seconds: 300 };
    const send = () => ctx!.app.fastify.inject({ method: 'POST', url: `/api/sessions/${ctx!.sessionId}/actions`, headers: { authorization: `Bearer ${ctx!.owner}` }, payload: body });
    expect((await send()).json().duplicate).toBe(false);
    expect((await send()).json().duplicate).toBe(true);
    expect((await ctx.snapshot()).session.timer.workshopExtensionSec).toBe(300);
  });

  it('timer controls derive from authoritative timestamps and milestones fire once', async () => {
    ctx = await setup();
    expect((await ctx.action({ type: 'pause' })).status).toBe(409);
    await ctx.action({ type: 'start' });
    ctx.clock.advance(5 * 60_000);
    await ctx.action({ type: 'pause' });
    ctx.clock.advance(10 * 60_000);
    await ctx.action({ type: 'resume' });
    ctx.clock.advance(4 * 60_000);
    let s = await ctx.snapshot();
    let v = computeTimer(s.session.timer, s.workshop.sections, s.workshop.totalDurationSec, s.serverNow);
    expect(v.activeElapsedMs).toBe(9 * 60_000);
    // The agenda is a list the teacher steps through by hand: items have no clock, so no item warnings.
    expect(s.workshop.sections.map((x) => x.title)).toEqual(['Welcome', 'Deploy', 'Q&A']);
    ctx.app.core.tick();
    s = await ctx.snapshot();
    expect(s.milestone).toBeNull();
    expect(s.session.timer.currentSectionIndex).toBe(0);
    expect((await ctx.action({ type: 'prev_section' })).status).toBe(409); // already on the first item
    await ctx.action({ type: 'next_section' });
    await ctx.action({ type: 'next_section' });
    s = await ctx.snapshot();
    expect(s.session.timer.currentSectionIndex).toBe(2);
    expect((await ctx.action({ type: 'next_section' })).status).toBe(409); // already on the last item
    await ctx.action({ type: 'prev_section' });
    expect((await ctx.snapshot()).session.timer.currentSectionIndex).toBe(1);
    // Workshop-level warnings still fire, once.
    ctx.clock.advance(42 * 60_000);
    ctx.app.core.tick();
    ctx.app.core.tick();
    s = await ctx.snapshot();
    expect(s.milestone?.key).toBe('workshop:10min');
    expect(s.session.timer.firedMilestones).toEqual(['workshop:10min']);
    await ctx.action({ type: 'extend_workshop', seconds: 300 });
    s = await ctx.snapshot();
    v = computeTimer(s.session.timer, s.workshop.sections, s.workshop.totalDurationSec, s.serverNow);
    expect(v.deadlineMs).toBe(3900_000);
  });

  it('repeated questions list themselves in Questions (no Save needed) and the alert stays open', async () => {
    ctx = await setup();
    await ctx.ingest([{ author: 'Jon', text: 'how do I set the API key env var?' }, { author: 'Kai', text: 'how do we set the API key env variable?' }]);
    let s = await ctx.snapshot();
    const a = openAlerts(s).find((x) => x.category === 'repeated_question')!;
    expect(a).toBeTruthy();
    expect(s.savedQuestions).toHaveLength(1);
    expect(s.savedQuestions[0]).toMatchObject({ status: 'open', sourceAlertId: a.id });
    expect(s.savedQuestions[0]!.evidence.map((e) => e.authorName).sort()).toEqual(['Jon', 'Kai']);
    // Acknowledging the alert leaves the question open for later; a teacher's own change sticks.
    await ctx.action({ type: 'ack_alert', alertId: a.id });
    await ctx.action({ type: 'question_status', questionId: s.savedQuestions[0]!.id, status: 'deferred' });
    s = await ctx.snapshot();
    expect(s.savedQuestions).toHaveLength(1);
    expect(s.savedQuestions[0]!.status).toBe('deferred');
  });

  it('saved questions: save from alert, defer, reopen, answer; evidence retained', async () => {
    ctx = await setup();
    await ctx.ingest([{ author: 'Jon', text: 'how do I set the API key env var?' }, { author: 'Kai', text: 'how do we set the API key env variable?' }]);
    const a = openAlerts(await ctx.snapshot()).find((x) => x.category === 'repeated_question')!;
    await ctx.action({ type: 'save_question', alertId: a.id, text: null });
    await ctx.action({ type: 'save_question', alertId: a.id, text: null }); // second save is a no-op
    let s = await ctx.snapshot();
    expect(s.savedQuestions).toHaveLength(1);
    const q = s.savedQuestions[0]!;
    expect(q.evidence.map((e) => e.authorName).sort()).toEqual(['Jon', 'Kai']);
    expect(s.alerts.find((x) => x.id === a.id)!.status).toBe('acknowledged');
    for (const status of ['deferred', 'open', 'answered']) await ctx.action({ type: 'question_status', questionId: q.id, status });
    s = await ctx.snapshot();
    expect(s.savedQuestions[0]!.status).toBe('answered');
    const exp = (await ctx.app.fastify.inject({ url: `/api/sessions/${ctx.sessionId}/export`, headers: { authorization: `Bearer ${ctx.owner}` } })).json();
    expect(exp.unresolvedQuestions).toHaveLength(0);
  });

  it('state survives a server restart (durable SQLite)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stagehand-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'db.sqlite');
    const db1 = openDb(file);
    ctx = await setup({ db: db1 });
    await ctx.action({ type: 'start' });
    await ctx.ingest([{ author: 'Ana', text: 'no sound' }, { author: 'Ben', text: 'no sound' }]);
    const before = await ctx.snapshot();
    const { owner, sessionId } = ctx;
    await ctx.app.close();
    db1.close();
    ctx = null;

    const db2 = openDb(file);
    const { buildApp } = await import('../src/app.js');
    const { testConfig } = await import('../src/config.js');
    const app2 = await buildApp({ config: testConfig(), db: db2, ticker: false, now: () => before.serverNow + 1000 });
    const snap = (await app2.fastify.inject({ url: `/api/sessions/${sessionId}/snapshot`, headers: { authorization: `Bearer ${owner}` } })).json() as Snapshot;
    expect(snap.session.status).toBe('running');
    expect(snap.alerts.map((a) => a.id)).toEqual(before.alerts.map((a) => a.id));
    expect(snap.session.timer.startedAt).toBe(before.session.timer.startedAt);
    await app2.close();
    db2.close();
  });

  it('migration 002 removes old demo/replay data and keeps real chat', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const { readFileSync } = await import('node:fs');
    const { migrate } = await import('../src/db.js');
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
    db.exec(readFileSync(new URL('../migrations/001_init.sql', import.meta.url), 'utf8'));
    db.prepare("INSERT INTO schema_migrations VALUES ('001_init.sql', 0)").run();
    db.exec(`INSERT INTO owners (id, created_at) VALUES ('o', 0);
      INSERT INTO workshops (id, owner_id, title, total_duration_sec, sections_json, settings_json, created_at, updated_at) VALUES ('w', 'o', 'W', 600, '[]', '{}', 0, 0);
      INSERT INTO sessions (id, workshop_id, owner_id, status, timer_json, is_demo, created_at, updated_at) VALUES ('s', 'w', 'o', 'ready', '{}', 1, 0, 0);`);
    const msg = db.prepare(
      `INSERT INTO messages (id, session_id, platform, source_key, observed_at, received_at, author_key, author_name, identity_quality, text, scope, is_replay)
       VALUES (?, 's', ?, ?, 0, 0, 'a', 'A', 'display_name', 't', 'everyone', ?)`,
    );
    msg.run('m-live', 'meet', 'k1', 0);
    msg.run('m-replay', 'replay', 'k2', 1);
    const alert = db.prepare("INSERT INTO alerts (id, session_id, cluster_id, status, data_json, raised_at, updated_at) VALUES (?, 's', 'c', 'open', ?, 0, 0)");
    alert.run('a-live', JSON.stringify({ isReplay: false, evidence: [{ id: 'm-live', isReplay: false }] }));
    alert.run('a-replay', JSON.stringify({ isReplay: true, evidence: [{ id: 'm-replay', isReplay: true }] }));

    expect(migrate(db)).toContain('002_remove_demo_mode.sql');
    expect((db.prepare('SELECT id FROM messages').all() as { id: string }[]).map((r) => r.id)).toEqual(['m-live']);
    expect((db.prepare('SELECT id FROM alerts').all() as { id: string }[]).map((r) => r.id)).toEqual(['a-live']);
    const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    expect(cols('messages')).not.toContain('is_replay');
    expect(cols('sessions')).not.toContain('is_demo');
    db.close();
  });

  it('has no demo or replay endpoint', async () => {
    ctx = await setup();
    const r = await ctx.app.fastify.inject({ method: 'POST', url: `/api/sessions/${ctx.sessionId}/replay`, headers: { authorization: `Bearer ${ctx.owner}` }, payload: { scenario: 'audio_complaints' } });
    expect(r.statusCode).toBe(404);
  });
});
