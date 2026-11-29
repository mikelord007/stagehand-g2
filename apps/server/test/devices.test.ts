import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { PairResponse, Snapshot, WorkshopSummary } from '@stagehand/shared';
import { setup, type Ctx } from './helpers.js';

/** Devices are paired once to the owner's account and follow the active workshop. */

let ctx: Ctx | null = null;
afterEach(async () => {
  await ctx?.close();
  ctx = null;
});

const H = (t: string) => ({ authorization: `Bearer ${t}` });
const inj = (c: Ctx, method: 'GET' | 'POST' | 'DELETE', url: string, token?: string, payload?: Record<string, unknown>) =>
  c.app.fastify.inject({ method, url, headers: token ? H(token) : {}, payload });

const batch = (text: string, key: string) => ({
  captureId: 'cap-12345678',
  sentAt: Date.now(),
  messages: [{ sourceKey: key, nativeId: null, platform: 'meet', originalTimestamp: null, observedAt: Date.now(), authorName: 'Ana', authorId: null, identityQuality: 'display_name', text, scope: 'everyone' }],
});
const hb = { captureId: 'cap-12345678', sentAt: 1, platform: 'meet', state: 'capturing', detail: '', lastMessageObservedAt: null, bufferedCount: 0, droppedCount: 0, skippedPrivate: 0, skippedAmbiguous: 0 };

async function newWorkshop(c: Ctx, title: string): Promise<WorkshopSummary> {
  return (await inj(c, 'POST', '/api/workshops', c.owner, { title, totalDurationSec: 1800, sections: [] })).json() as WorkshopSummary;
}

describe('pair once, follow the active workshop', () => {
  it('account-level pairing code; the extension follows new, selected and started workshops', async () => {
    ctx = await setup();
    const code = (await inj(ctx, 'POST', '/api/pairing-codes', ctx.owner, { kind: 'extension' })).json().code as string;
    const paired = (await inj(ctx, 'POST', '/api/pair', undefined, { code, kind: 'extension', label: 'Chrome' })).json() as PairResponse;
    expect(paired.workshopId).toBe(ctx.workshop.workshop.id);

    // A new workshop becomes active: chat goes there without re-pairing.
    const b = await newWorkshop(ctx, 'Tuesday workshop');
    let h = (await inj(ctx, 'POST', '/api/ingest/heartbeat', paired.token, hb)).json();
    expect(h).toMatchObject({ workshopId: b.workshop.id, workshopTitle: 'Tuesday workshop' });
    expect((await inj(ctx, 'POST', '/api/ingest/batch', paired.token, batch('hello B', 'b1'))).json().sessionId).toBe(b.currentSession!.id);

    // Starting a run makes that workshop active, even if another was selected later.
    await ctx.action({ type: 'start' });
    await inj(ctx, 'POST', '/api/active-workshop', ctx.owner, { workshopId: b.workshop.id });
    h = (await inj(ctx, 'POST', '/api/ingest/heartbeat', paired.token, hb)).json();
    expect(h.workshopId).toBe(ctx.workshop.workshop.id);
    expect((await inj(ctx, 'POST', '/api/ingest/batch', paired.token, batch('hello A', 'a1'))).json().sessionId).toBe(ctx.sessionId);

    // Ending it hands over to the selected workshop.
    await ctx.action({ type: 'end' });
    h = (await inj(ctx, 'POST', '/api/ingest/heartbeat', paired.token, hb)).json();
    expect(h.workshopId).toBe(b.workshop.id);
  });

  it('devices survive deleting a workshop; with no workshops, ingest waits and heartbeats still work', async () => {
    ctx = await setup();
    const before = (await inj(ctx, 'GET', '/api/clients', ctx.owner)).json() as { id: string }[];
    expect(before).toHaveLength(2);
    await inj(ctx, 'DELETE', `/api/workshops/${ctx.workshop.workshop.id}`, ctx.owner);
    expect((await inj(ctx, 'GET', '/api/clients', ctx.owner)).json()).toHaveLength(2);
    const h = await inj(ctx, 'POST', '/api/ingest/heartbeat', ctx.extToken, hb);
    expect(h.statusCode).toBe(200);
    expect(h.json()).toMatchObject({ sessionId: null, workshopId: null, outboxPending: 0 });
    const r = await inj(ctx, 'POST', '/api/ingest/batch', ctx.extToken, batch('hi', 'x1'));
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('no_active_session');
    // The old token keeps working once a workshop exists again.
    const n = await newWorkshop(ctx, 'Fresh');
    expect((await inj(ctx, 'POST', '/api/ingest/batch', ctx.extToken, batch('hi', 'x2'))).json().sessionId).toBe(n.currentSession!.id);
  });

  it('the phone plugin switches to the workshop that starts, over the same socket', async () => {
    ctx = await setup();
    await ctx.app.fastify.listen({ port: 0, host: '127.0.0.1' });
    const port = (ctx.app.fastify.server.address() as { port: number }).port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const snaps: Snapshot[] = [];
    ws.on('message', (m) => {
      const f = JSON.parse(m.toString());
      if (f.type === 'snapshot') snaps.push(f.snapshot);
    });
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'hello', token: ctx.pluginToken, workshopId: '', clientTime: Date.now() }));
    await new Promise((r) => setTimeout(r, 300));
    expect(snaps.at(-1)?.workshop.id).toBe(ctx.workshop.workshop.id);
    const b = await newWorkshop(ctx, 'Afternoon workshop');
    await inj(ctx, 'POST', `/api/sessions/${b.currentSession!.id}/actions`, ctx.pluginToken, { clientActionId: 'start-b-0001', type: 'start' });
    await new Promise((r) => setTimeout(r, 500));
    expect(snaps.at(-1)?.workshop.title).toBe('Afternoon workshop');
    expect(snaps.at(-1)?.session.status).toBe('running');
    ws.close();
  });

  it('old workshop-scoped pairing routes still work and create account-level devices', async () => {
    ctx = await setup();
    const code = (await inj(ctx, 'POST', `/api/workshops/${ctx.workshop.workshop.id}/pairing-codes`, ctx.owner, { kind: 'plugin' })).json().code;
    const p = (await inj(ctx, 'POST', '/api/pair', undefined, { code, kind: 'plugin', label: 'Phone 2' })).json() as PairResponse;
    expect(p.workshopTitle).toBe('Intro to Deploys');
    expect((await inj(ctx, 'GET', `/api/workshops/${ctx.workshop.workshop.id}/clients`, ctx.owner)).json()).toHaveLength(3);
  });
});

describe('migration 004', () => {
  it('turns workshop-bound devices into account devices without losing them', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const { readFileSync } = await import('node:fs');
    const { migrate } = await import('../src/db.js');
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
    for (const f of ['001_init.sql', '002_remove_demo_mode.sql', '003_calendar_context_answers.sql']) {
      db.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
      db.prepare('INSERT INTO schema_migrations VALUES (?, 0)').run(f);
    }
    db.exec(`INSERT INTO owners (id, created_at) VALUES ('o', 0);
      INSERT INTO workshops (id, owner_id, title, total_duration_sec, sections_json, settings_json, created_at, updated_at) VALUES ('w', 'o', 'W', 600, '[]', '{}', 0, 0);
      INSERT INTO paired_clients (id, owner_id, workshop_id, kind, label, created_at, expires_at) VALUES ('c', 'o', 'w', 'extension', 'Chrome', 0, 9999999999999);
      INSERT INTO tokens (token_hash, kind, owner_id, workshop_id, client_id, created_at, expires_at) VALUES ('h', 'extension', 'o', 'w', 'c', 0, 9999999999999);`);
    expect(migrate(db)).toContain('004_account_devices.sql');
    expect(db.prepare('SELECT workshop_id FROM tokens').get()).toEqual({ workshop_id: null });
    db.exec("DELETE FROM workshops WHERE id = 'w'");
    expect((db.prepare('SELECT COUNT(*) AS n FROM paired_clients').get() as { n: number }).n).toBe(1);
    expect((db.prepare('SELECT COUNT(*) AS n FROM tokens').get() as { n: number }).n).toBe(1);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    db.close();
  });
});
