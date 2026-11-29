import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { setup, type Ctx } from './helpers.js';
import { createOwnerLoginCode, ensureOwner } from '../src/auth.js';

let ctx: Ctx | null = null;
afterEach(async () => {
  await ctx?.close();
  ctx = null;
});

const inj = (c: Ctx, method: string, url: string, token?: string, payload?: unknown) =>
  c.app.fastify.inject({ method: method as 'GET', url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: payload as object });

describe('owner login codes', () => {
  it('are single use and expire', async () => {
    ctx = await setup();
    const owner = ensureOwner(ctx.db);
    const { code } = createOwnerLoginCode(ctx.db, owner, ctx.clock.t);
    expect((await inj(ctx, 'POST', '/api/auth/owner-login', undefined, { code })).statusCode).toBe(200);
    const reused = await inj(ctx, 'POST', '/api/auth/owner-login', undefined, { code });
    expect(reused.statusCode).toBe(401);
    expect(reused.json().error).toBe('code_used');
    const { code: c2 } = createOwnerLoginCode(ctx.db, owner, ctx.clock.t);
    ctx.clock.advance(16 * 60_000);
    expect((await inj(ctx, 'POST', '/api/auth/owner-login', undefined, { code: c2 })).json().error).toBe('code_expired');
  });
});

describe('pairing', () => {
  const newCode = async (c: Ctx, kind = 'extension') =>
    (await inj(c, 'POST', `/api/workshops/${c.workshop.workshop.id}/pairing-codes`, c.owner, { kind })).json().code as string;

  it('rejects expired, reused and wrong-kind codes', async () => {
    ctx = await setup();
    const code = await newCode(ctx);
    expect((await inj(ctx, 'POST', '/api/pair', undefined, { code, kind: 'extension', label: 'x' })).statusCode).toBe(200);
    expect((await inj(ctx, 'POST', '/api/pair', undefined, { code, kind: 'extension', label: 'x' })).json().error).toBe('code_used');
    const code2 = await newCode(ctx);
    expect((await inj(ctx, 'POST', '/api/pair', undefined, { code: code2, kind: 'plugin', label: 'x' })).json().error).toBe('wrong_kind');
    const code3 = await newCode(ctx);
    ctx.clock.advance(11 * 60_000);
    expect((await inj(ctx, 'POST', '/api/pair', undefined, { code: code3, kind: 'extension', label: 'x' })).json().error).toBe('code_expired');
  });

  it('accepts codes typed without dash or in lowercase', async () => {
    ctx = await setup();
    const code = (await newCode(ctx)).replace('-', '').toLowerCase();
    expect((await inj(ctx, 'POST', '/api/pair', undefined, { code, kind: 'extension', label: 'x' })).statusCode).toBe(200);
  });

  it('rate-limits code redemption', async () => {
    ctx = await setup();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await inj(ctx, 'POST', '/api/pair', undefined, { code: 'AAAA-BBBB', kind: 'extension', label: 'x' })).statusCode);
    expect(statuses.slice(0, 8).every((s) => s === 401)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });

  it('app devices can mint pairing codes; extension tokens cannot', async () => {
    ctx = await setup();
    expect((await inj(ctx, 'POST', `/api/workshops/${ctx.workshop.workshop.id}/pairing-codes`, ctx.pluginToken, { kind: 'extension' })).statusCode).toBe(201);
    expect((await inj(ctx, 'POST', '/api/pairing-codes', ctx.pluginToken, { kind: 'plugin' })).statusCode).toBe(201);
    expect((await inj(ctx, 'POST', `/api/workshops/${ctx.workshop.workshop.id}/pairing-codes`, ctx.extToken, { kind: 'extension' })).statusCode).toBe(403);
    expect((await inj(ctx, 'POST', '/api/pairing-codes', ctx.extToken, { kind: 'plugin' })).statusCode).toBe(403);
    expect((await inj(ctx, 'POST', '/api/pairing-codes')).statusCode).toBe(401);
  });
});

describe('authorization', () => {
  it('a session id alone is not authentication', async () => {
    ctx = await setup();
    expect((await inj(ctx, 'GET', `/api/sessions/${ctx.sessionId}/snapshot`)).statusCode).toBe(401);
    expect((await inj(ctx, 'GET', `/api/sessions/${ctx.sessionId}/snapshot`, 'shp_not_a_real_token_xxxxxxxxxxxx')).statusCode).toBe(401);
  });

  it('extension tokens can ingest but cannot read or manage anything', async () => {
    ctx = await setup();
    const wid = ctx.workshop.workshop.id;
    const sid = ctx.sessionId;
    const denied: [string, string, unknown?][] = [
      ['GET', `/api/sessions/${sid}/snapshot`],
      ['GET', `/api/sessions/${sid}/messages`],
      ['GET', `/api/sessions/${sid}/export`],
      ['GET', `/api/sessions/${sid}/metrics`],
      ['DELETE', `/api/sessions/${sid}/messages`],
      ['POST', `/api/sessions/${sid}/actions`, { clientActionId: 'act-12345678', type: 'start' }],
      ['GET', '/api/workshops'],
      ['POST', '/api/workshops', { title: 'X', totalDurationSec: 600, sections: [] }],
      ['GET', `/api/workshops/${wid}`],
      ['PATCH', `/api/workshops/${wid}`, { title: 'Renamed' }],
      ['DELETE', `/api/workshops/${wid}`],
      ['POST', `/api/workshops/${wid}/sessions`, {}],
      ['GET', `/api/workshops/${wid}/context`],
      ['POST', `/api/workshops/${wid}/context/rebuild`, {}],
      ['GET', '/api/clients'],
      ['POST', '/api/clients/cli_x/revoke', {}],
      ['POST', '/api/active-workshop', { workshopId: wid }],
      ['POST', '/api/auth/logout', {}],
    ];
    for (const [method, url, body] of denied) {
      expect((await inj(ctx, method, url, ctx.extToken, body)).statusCode, `${method} ${url}`).toBe(403);
    }
    expect((await inj(ctx, 'GET', `/api/workshops/${wid}`, ctx.owner)).json().workshop.title).toBe('Intro to Deploys');
    const me = (await inj(ctx, 'GET', '/api/me', ctx.extToken)).json();
    expect(me).toMatchObject({ kind: 'extension', role: 'extension', label: 'test extension' });
  });

  it('app-device tokens reach every workshop of their own account, but cannot ingest', async () => {
    ctx = await setup();
    const other = await inj(ctx, 'POST', '/api/workshops', ctx.owner, { title: 'Other', totalDurationSec: 600, sections: [] });
    const otherSession = other.json().currentSession.id;
    // Devices follow the owner's active workshop; make the original one active again.
    expect((await inj(ctx, 'POST', '/api/active-workshop', ctx.owner, { workshopId: ctx.workshop.workshop.id })).statusCode).toBe(200);
    expect((await inj(ctx, 'GET', `/api/sessions/${otherSession}/snapshot`, ctx.pluginToken)).statusCode).toBe(200);
    expect((await inj(ctx, 'GET', `/api/sessions/${ctx.sessionId}/snapshot`, ctx.pluginToken)).statusCode).toBe(200);
    expect((await inj(ctx, 'DELETE', `/api/sessions/${ctx.sessionId}/messages`, ctx.pluginToken)).statusCode).toBe(200);
    for (const t of [ctx.pluginToken, ctx.owner]) {
      expect((await inj(ctx, 'POST', '/api/ingest/batch', t, { captureId: 'cap-12345678', sentAt: 1, messages: [] })).statusCode).toBe(403);
      expect((await inj(ctx, 'POST', '/api/ingest/heartbeat', t, {})).statusCode).toBe(403);
    }
    const r = await inj(ctx, 'POST', `/api/sessions/${otherSession}/actions`, ctx.pluginToken, { clientActionId: 'act-12345678', type: 'start' });
    expect(r.statusCode).toBe(200);
    // Ids that do not exist look exactly like ids of someone else's data.
    expect((await inj(ctx, 'GET', '/api/sessions/ses_nope/snapshot', ctx.pluginToken)).statusCode).toBe(404);
  });

  it('revoked tokens fail immediately', async () => {
    ctx = await setup();
    const clients = (await inj(ctx, 'GET', `/api/workshops/${ctx.workshop.workshop.id}/clients`, ctx.owner)).json() as { id: string; kind: string }[];
    const plugin = clients.find((c) => c.kind === 'plugin')!;
    expect((await inj(ctx, 'POST', `/api/clients/${plugin.id}/revoke`, ctx.owner)).statusCode).toBe(200);
    expect((await inj(ctx, 'GET', `/api/sessions/${ctx.sessionId}/snapshot`, ctx.pluginToken)).statusCode).toBe(401);
  });

  it('enforces payload limits and validates bodies', async () => {
    ctx = await setup();
    const huge = 'x'.repeat(300 * 1024);
    const r = await inj(ctx, 'POST', '/api/ingest/batch', ctx.extToken, { captureId: 'cap-12345678', sentAt: 1, messages: [{ text: huge }] });
    expect(r.statusCode).toBe(413);
    const tooMany = Array.from({ length: 101 }, (_, i) => ({ sourceKey: `k${i}`, nativeId: null, platform: 'meet', originalTimestamp: null, observedAt: 1, authorName: 'a', authorId: null, identityQuality: 'display_name', text: 'hi', scope: 'everyone' }));
    expect((await inj(ctx, 'POST', '/api/ingest/batch', ctx.extToken, { captureId: 'cap-12345678', sentAt: 1, messages: tooMany })).statusCode).toBe(400);
  });

  it('never stores private or ambiguous-scope messages', async () => {
    ctx = await setup();
    const base = { nativeId: null, platform: 'zoom', originalTimestamp: null, observedAt: ctx.clock.t, authorName: 'Ana', authorId: null, identityQuality: 'display_name', text: 'no sound' };
    const r = await inj(ctx, 'POST', '/api/ingest/batch', ctx.extToken, {
      captureId: 'cap-12345678',
      sentAt: ctx.clock.t,
      messages: [{ ...base, sourceKey: 'p1', scope: 'private' }, { ...base, sourceKey: 'p2', scope: 'ambiguous' }],
    });
    expect(r.json().accepted).toBe(0);
    expect(r.json().rejected.map((x: { reason: string }) => x.reason)).toEqual(['scope_private_not_accepted', 'scope_ambiguous_not_accepted']);
  });

  it('returns chat text as JSON data (escaping is the UI’s job, never HTML)', async () => {
    ctx = await setup();
    await ctx.ingest([{ author: '<img src=x onerror=alert(1)>', text: '<script>alert(1)</script> no sound' }, { author: 'Ben', text: 'no sound' }]);
    const r = await inj(ctx, 'GET', `/api/sessions/${ctx.sessionId}/snapshot`, ctx.owner);
    expect(r.headers['content-type']).toMatch(/application\/json/);
    expect(r.json().alerts[0].evidence.some((e: { text: string }) => e.text.includes('<script>'))).toBe(true);
  });
});

describe('websocket auth', () => {
  async function listen(c: Ctx) {
    await c.app.fastify.listen({ port: 0, host: '127.0.0.1' });
    const addr = c.app.fastify.server.address() as { port: number };
    return `ws://127.0.0.1:${addr.port}/ws`;
  }
  const closeCode = (ws: WebSocket) => new Promise<number>((r) => ws.on('close', (code) => r(code)));

  it('rejects an unauthorized subscription', async () => {
    ctx = await setup();
    const url = await listen(ctx);
    const ws = new WebSocket(url);
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'hello', token: 'shp_bogus_token_value_000000000', workshopId: ctx.workshop.workshop.id, clientTime: Date.now() }));
    expect(await closeCode(ws)).toBe(4401);
  });

  it('rejects extension tokens; an app device gets the workshop it asks for, or the active one for ""', async () => {
    ctx = await setup();
    const url = await listen(ctx);
    const ws = new WebSocket(url);
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'hello', token: ctx.extToken, workshopId: ctx.workshop.workshop.id, clientTime: Date.now() }));
    expect(await closeCode(ws)).toBe(4401);
    const other = await inj(ctx, 'POST', '/api/workshops', ctx.owner, { title: 'Other', totalDurationSec: 600, sections: [] });
    const ws2 = new WebSocket(url);
    await new Promise((r) => ws2.on('open', r));
    await inj(ctx, 'POST', '/api/active-workshop', ctx.owner, { workshopId: ctx.workshop.workshop.id });
    // Asking for a specific (non-active) workshop of the account: that one.
    const frames: { type: string; snapshot?: { workshop: { id: string } } }[] = [];
    ws2.on('message', (m) => frames.push(JSON.parse(m.toString())));
    ws2.send(JSON.stringify({ type: 'hello', token: ctx.pluginToken, workshopId: other.json().workshop.id, clientTime: Date.now() }));
    await new Promise((r) => setTimeout(r, 300));
    expect(frames.find((f) => f.type === 'snapshot')?.snapshot?.workshop.id).toBe(other.json().workshop.id);
    ws2.close();
    // Empty workshopId: the account's active workshop.
    const ws3 = new WebSocket(url);
    await new Promise((r) => ws3.on('open', r));
    const frames3: { type: string; snapshot?: { workshop: { id: string } } }[] = [];
    ws3.on('message', (m) => frames3.push(JSON.parse(m.toString())));
    ws3.send(JSON.stringify({ type: 'hello', token: ctx.pluginToken, workshopId: '', clientTime: Date.now() }));
    await new Promise((r) => setTimeout(r, 300));
    expect(frames3.find((f) => f.type === 'snapshot')?.snapshot?.workshop.id).toBe(ctx.workshop.workshop.id);
    ws3.close();
    // A workshop id that does not exist (or is someone else's) is refused.
    const ws4 = new WebSocket(url);
    await new Promise((r) => ws4.on('open', r));
    ws4.send(JSON.stringify({ type: 'hello', token: ctx.pluginToken, workshopId: 'wks_nope', clientTime: Date.now() }));
    expect(await closeCode(ws4)).toBe(4403);
  });

  it('a revoked device loses its open socket and cannot reconnect', async () => {
    ctx = await setup();
    const url = await listen(ctx);
    const ws = new WebSocket(url);
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'hello', token: ctx.pluginToken, workshopId: '', clientTime: Date.now() }));
    await new Promise((r) => setTimeout(r, 200));
    const closed = closeCode(ws);
    const me = (await inj(ctx, 'GET', '/api/me', ctx.pluginToken)).json();
    expect((await inj(ctx, 'POST', `/api/clients/${me.clientId}/revoke`, ctx.owner)).statusCode).toBe(200);
    expect(await closed).toBe(4401);
    const again = new WebSocket(url);
    await new Promise((r) => again.on('open', r));
    again.send(JSON.stringify({ type: 'hello', token: ctx.pluginToken, workshopId: '', clientTime: Date.now() }));
    expect(await closeCode(again)).toBe(4401);
  });
});
