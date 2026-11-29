import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { z } from 'zod';
import type { CalendarCandidate, CalendarScanResponse, GoogleStatus, PairedClient, Snapshot, WorkshopContext, WorkshopSummary } from '@stagehand/shared';
import { setup, type Ctx } from './helpers.js';
import { FakeGoogle } from './fakeGoogle.js';
import { buildApp, type App } from '../src/app.js';
import { testConfig } from '../src/config.js';
import { createOwnerLoginCode, ensureOwner, hashSecret } from '../src/auth.js';
import { ScriptedClassifier, type AiInput } from '../src/intelligence/ai.js';
import { ScriptedLlm, type LlmRequest } from '../src/intelligence/llm.js';
import type { GEvent } from '../src/integrations/google.js';

/**
 * Accounts, Sign in with Google, app devices and isolation between accounts.
 * Google is the in-memory fake (test/fakeGoogle.ts); the real consent screen is only testable by a person.
 */

let ctx: Ctx | null = null;
let extraApp: App | null = null;
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  await ctx?.close();
  ctx = null;
  await extraApp?.close();
  extraApp = null;
});

const googleConfig = { google: { clientId: 'cid', clientSecret: 'csecret' }, publicUrl: 'https://stagehand.example.org' };

type Body = Record<string, unknown> | undefined;
const inj = (c: Ctx, method: string, url: string, token?: string, payload?: Body) =>
  c.app.fastify.inject({ method: method as 'GET', url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload });

function llm(): ScriptedLlm {
  return new ScriptedLlm((req: LlmRequest<z.ZodType>) => {
    const all = req.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    switch (req.task) {
      case 'detect_workshops':
        return { results: [...all.matchAll(/"event_id":"([^"]+)"/g)].map((m) => ({ event_id: m[1]!, is_workshop: true, confidence: 0.9, reason: 'A class you teach' })) };
      case 'propose_agenda':
        return { title: 'Deploy your first API', sections: [{ title: 'Setup', minutes: 30, cue: '' }, { title: 'Deploy', minutes: 60, cue: '' }] };
      case 'write_brief':
        return { brief: 'Students deploy with vercel. Fix 403 by running vercel login.' };
      case 'draft_answer':
        return { can_answer: true, answer: 'Run vercel login, then deploy again.', glasses_summary: 'Run vercel login', source_titles: [], reason: '' };
    }
  });
}

const START = 1_800_000_000_000 + 2 * 86400_000;
function event(id: string, summary: string): GEvent {
  return {
    id,
    status: 'confirmed',
    summary,
    description: 'Hands-on.',
    updated: '2026-11-01T00:00:00Z',
    start: { dateTime: new Date(START).toISOString() },
    end: { dateTime: new Date(START + 90 * 60_000).toISOString() },
    organizer: { self: true },
    attendees: [{ email: 'me@x', self: true, organizer: true, responseStatus: 'accepted' }, { email: 'a@x' }],
  };
}

interface Login {
  requestId: string;
  pollSecret: string;
  authUrl: URL;
  state: string;
  expiresAt: number;
}
async function startLogin(c: Ctx, label?: string): Promise<Login> {
  const r = await inj(c, 'POST', '/api/auth/google/start', undefined, label ? { label } : {});
  expect(r.statusCode).toBe(200);
  const b = r.json() as { requestId: string; pollSecret: string; authUrl: string; expiresAt: number };
  const authUrl = new URL(b.authUrl);
  return { requestId: b.requestId, pollSecret: b.pollSecret, authUrl, state: authUrl.searchParams.get('state')!, expiresAt: b.expiresAt };
}
const consent = (c: Ctx, l: Login, code = 'good-code') => c.app.fastify.inject({ url: `/api/google/callback?state=${l.state}&code=${encodeURIComponent(code)}` });
const poll = (c: Ctx, l: Pick<Login, 'requestId' | 'pollSecret'>) => inj(c, 'POST', '/api/auth/google/poll', undefined, { requestId: l.requestId, pollSecret: l.pollSecret });

interface SignedIn {
  token: string;
  clientId: string;
  ownerId: string;
  email: string | null;
  workshopId: string | null;
}
/** The whole flow: start in the app, consent in the "browser", collect by polling. */
async function signIn(c: Ctx, code = 'good-code', label?: string): Promise<SignedIn> {
  const l = await startLogin(c, label);
  const cb = await consent(c, l, code);
  expect(cb.body).toContain('Signed in');
  const p = await poll(c, l);
  expect(p.statusCode).toBe(200);
  expect(p.json().status).toBe('approved');
  await c.app.calendar.drain();
  return p.json() as SignedIn;
}

async function listen(c: Ctx): Promise<string> {
  await c.app.fastify.listen({ port: 0, host: '127.0.0.1' });
  return `ws://127.0.0.1:${(c.app.fastify.server.address() as { port: number }).port}/ws`;
}
interface Sock {
  ws: WebSocket;
  frames: { type: string; snapshot?: Snapshot; code?: string }[];
  closed: Promise<number>;
}
async function hello(url: string, token: string, workshopId: string): Promise<Sock> {
  const ws = new WebSocket(url);
  sockets.push(ws);
  const frames: Sock['frames'] = [];
  ws.on('message', (m) => frames.push(JSON.parse(m.toString())));
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', token, workshopId, clientTime: Date.now() }));
  await Promise.race([closed, new Promise((r) => setTimeout(r, 300))]);
  return { ws, frames, closed };
}
const lastSnapshot = (s: Sock) => s.frames.filter((f) => f.type === 'snapshot').at(-1)?.snapshot;

const newWorkshop = async (c: Ctx, token: string, title: string) =>
  (await inj(c, 'POST', '/api/workshops', token, { title, totalDurationSec: 1800, sections: [] })).json() as WorkshopSummary;

const batch = (text: string, key: string) => ({
  captureId: 'cap-12345678',
  sentAt: Date.now(),
  messages: [{ sourceKey: key, nativeId: null, platform: 'meet', originalTimestamp: null, observedAt: Date.now(), authorName: 'Ana', authorId: null, identityQuality: 'display_name', text, scope: 'everyone' }],
});
const hb = { captureId: 'cap-12345678', sentAt: 1, platform: 'meet', state: 'capturing', detail: '', lastMessageObservedAt: null, bufferedCount: 0, droppedCount: 0, skippedPrivate: 0, skippedAmbiguous: 0 };

/* ----------------------------------------------------------- sign-in methods */

describe('sign-in methods', () => {
  it('tells the app which buttons to show', async () => {
    ctx = await setup();
    expect((await inj(ctx, 'GET', '/api/auth/methods')).json()).toEqual({ google: false, setupCode: true });
    const start = await inj(ctx, 'POST', '/api/auth/google/start', undefined, {});
    expect(start.statusCode).toBe(503);
    expect(start.json().error).toBe('google_not_configured');
    await ctx.close();
    ctx = await setup({ config: googleConfig });
    expect((await inj(ctx, 'GET', '/api/auth/methods')).json()).toEqual({ google: true, setupCode: true });
  });
});

/* ------------------------------------------------------- sign in with Google */

describe('sign in with Google', () => {
  it('start → consent in the browser → poll: an app device with the calendar already connected', async () => {
    const g = new FakeGoogle();
    g.events = [event('ws1', 'Workshop: Deploy')];
    ctx = await setup({ config: googleConfig, googleFetch: g.fetch, llm: llm() });
    const l = await startLogin(ctx, 'Pixel 9');
    // Same consent as the calendar connection: one step gives the account and the calendar.
    expect(l.authUrl.origin + l.authUrl.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(l.authUrl.searchParams.get('redirect_uri')).toBe('https://stagehand.example.org/api/google/callback');
    expect(l.authUrl.searchParams.get('scope')).toBe('openid email https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/drive.readonly');
    expect(l.authUrl.searchParams.get('access_type')).toBe('offline');
    expect(l.authUrl.searchParams.get('prompt')).toBe('consent');
    expect(l.authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(l.expiresAt).toBe(ctx.clock.t + 10 * 60_000);

    // Poll before the consent: still pending, nothing handed out.
    expect((await poll(ctx, l)).json()).toEqual({ status: 'pending' });

    const cb = await consent(ctx, l);
    expect(cb.statusCode).toBe(200);
    expect(cb.headers['content-type']).toMatch(/text\/html/);
    expect(cb.headers['content-security-policy']).toContain("default-src 'none'");
    expect(cb.body).toContain('Signed in. Return to Stagehand.');
    expect(cb.body).not.toContain(l.pollSecret);

    const p = await poll(ctx, l);
    expect(p.statusCode).toBe(200);
    const signed = p.json() as SignedIn & { status: string; kind: string; expiresAt: number };
    expect(signed).toMatchObject({ status: 'approved', kind: 'plugin', email: 'teacher@example.com', workshopId: null });
    expect(signed.token).toMatch(/^shp_/);
    expect(signed.expiresAt).toBeGreaterThan(ctx.clock.t);

    // The token is handed out exactly once.
    const again = await poll(ctx, l);
    expect(again.statusCode).toBe(410);
    expect(again.json().error).toBe('consumed');

    // It is an app device of a brand-new account (not the account `setup()` created).
    const me = (await inj(ctx, 'GET', '/api/me', signed.token)).json();
    expect(me).toMatchObject({ kind: 'plugin', role: 'app', clientId: signed.clientId, email: 'teacher@example.com', label: 'Pixel 9', ownerId: signed.ownerId, workshopId: null });
    const legacy = (await inj(ctx, 'GET', '/api/me', ctx.owner)).json();
    expect(legacy.ownerId).not.toBe(signed.ownerId);
    expect((await inj(ctx, 'GET', '/api/workshops', signed.token)).json()).toEqual([]);
    const devices = (await inj(ctx, 'GET', '/api/clients', signed.token)).json() as PairedClient[];
    expect(devices.map((d) => [d.id, d.kind, d.label])).toEqual([[signed.clientId, 'plugin', 'Pixel 9']]);

    // Calendar is connected by the same consent, and the first scan already ran.
    await ctx.app.calendar.drain();
    const status = (await inj(ctx, 'GET', '/api/google/status', signed.token)).json() as GoogleStatus;
    expect(status).toMatchObject({ configured: true, connected: true, email: 'teacher@example.com', redirectReachable: 'public_https' });
    expect(status.lastSyncAt).not.toBeNull();
    const cands = (await inj(ctx, 'GET', '/api/calendar/candidates', signed.token)).json() as CalendarCandidate[];
    expect(cands.map((c) => [c.eventId, c.status])).toEqual([['ws1', 'suggested']]);

    // Nothing secret is stored in the clear.
    const dump = JSON.stringify({
      req: ctx.db.prepare('SELECT * FROM login_requests').all(),
      tok: ctx.db.prepare('SELECT * FROM tokens').all(),
      goo: ctx.db.prepare('SELECT * FROM google_accounts').all(),
      st: ctx.db.prepare('SELECT * FROM oauth_states').all(),
    });
    expect(dump).not.toContain(l.pollSecret);
    expect(dump).not.toContain(signed.token);
    expect(dump).not.toContain('rt-secret-123');
    expect(dump).not.toContain(l.state);
    expect(dump).toContain(hashSecret(l.pollSecret));
    expect(dump).toContain(hashSecret(signed.token));
  });

  it('a wrong poll secret gets 401 and learns nothing, before and after the consent', async () => {
    const g = new FakeGoogle();
    ctx = await setup({ config: googleConfig, googleFetch: g.fetch });
    const l = await startLogin(ctx);
    const wrong = { requestId: l.requestId, pollSecret: 'x'.repeat(43) };
    const unknown = { requestId: 'lrq_doesnotexist0000', pollSecret: l.pollSecret };
    const before = await poll(ctx, wrong);
    expect(before.statusCode).toBe(401);
    await consent(ctx, l);
    const after = await poll(ctx, wrong);
    expect(after.statusCode).toBe(401);
    expect(after.body).toBe(before.body); // approved looks the same as pending
    expect((await poll(ctx, unknown)).body).toBe(before.body); // and the same as "no such request"
    expect(after.body).not.toMatch(/shp_|approved|pending/);
    // The wrong guesses did not burn the request: its owner still collects the token…
    const ok = await poll(ctx, l);
    expect(ok.json().status).toBe('approved');
    // …and once it is collected a wrong secret still learns nothing.
    expect((await poll(ctx, wrong)).body).toBe(before.body);
    expect((await poll(ctx, l)).statusCode).toBe(410);
    // Malformed bodies are rejected by validation.
    expect((await inj(ctx, 'POST', '/api/auth/google/poll', undefined, { requestId: l.requestId })).statusCode).toBe(400);
  });

  it('requests expire: no late consent, no late collection', async () => {
    const g = new FakeGoogle();
    ctx = await setup({ config: googleConfig, googleFetch: g.fetch });
    // Never consented.
    const a = await startLogin(ctx);
    ctx.clock.advance(10 * 60_000 + 1);
    expect((await poll(ctx, a)).json()).toMatchObject({ status: 'expired' });
    const late = await consent(ctx, a);
    expect(late.body).not.toContain('Signed in');
    expect((await poll(ctx, a)).json()).toMatchObject({ status: 'expired' });
    // Consented in time, collected too late.
    const b = await startLogin(ctx);
    expect((await consent(ctx, b)).body).toContain('Signed in');
    ctx.clock.advance(10 * 60_000 + 1);
    expect((await poll(ctx, b)).json()).toMatchObject({ status: 'expired' });
    expect((ctx.db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE kind = 'plugin'").get() as { n: number }).n).toBe(1); // only setup()'s phone
  });

  it('the OAuth state is single use, and a failed or declined consent denies the request', async () => {
    const g = new FakeGoogle();
    ctx = await setup({ config: googleConfig, googleFetch: g.fetch });
    const l = await startLogin(ctx);
    expect((await consent(ctx, l)).body).toContain('Signed in');
    // Replaying the callback URL (browser history, a proxy log) does nothing.
    const replay = await consent(ctx, l);
    expect(replay.body).not.toContain('Signed in');
    expect((await poll(ctx, l)).json().status).toBe('approved');
    expect((await consent(ctx, l)).body).not.toContain('Signed in');
    expect((ctx.db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE kind = 'plugin'").get() as { n: number }).n).toBe(2);

    // Declined at Google.
    const d = await startLogin(ctx);
    const declined = await ctx.app.fastify.inject({ url: `/api/google/callback?state=${d.state}&error=access_denied` });
    expect(declined.body).toContain('Not signed in');
    expect((await poll(ctx, d)).json()).toMatchObject({ status: 'denied' });
    // A bad authorization code.
    const b = await startLogin(ctx);
    expect((await consent(ctx, b, 'stolen-or-invalid')).body).toContain('Not signed in');
    expect((await poll(ctx, b)).json()).toMatchObject({ status: 'denied' });
    // A denied request can never be approved later.
    expect((await consent(ctx, b)).body).not.toContain('Signed in');
    expect((await poll(ctx, b)).json()).toMatchObject({ status: 'denied' });
    // A made-up state.
    const forged = await ctx.app.fastify.inject({ url: '/api/google/callback?state=forged-state-value&code=good-code' });
    expect(forged.body).not.toContain('Signed in');
    expect(forged.body).not.toContain('>Connected<');
  });

  it('states are bound to their flow: a calendar-connect state cannot sign anyone in, and a login state cannot connect a calendar to someone else', async () => {
    const g = new FakeGoogle();
    g.users.mallory = { sub: 'sub-mallory', email: 'mallory@example.com', email_verified: true };
    ctx = await setup({ config: googleConfig, googleFetch: g.fetch });
    const victimId = (await inj(ctx, 'GET', '/api/me', ctx.owner)).json().ownerId as string;

    // Mallory holds a pending login request and gets hold of the victim's calendar-connect link.
    const mallory = await startLogin(ctx);
    const connectUrl = new URL((await inj(ctx, 'POST', '/api/google/connect', ctx.owner)).json().authUrl);
    const cb = await ctx.app.fastify.inject({ url: `/api/google/callback?state=${connectUrl.searchParams.get('state')}&code=good-code` });
    expect(cb.body).toContain('Connected');
    expect(cb.body).not.toContain('Signed in');
    expect((await poll(ctx, mallory)).json()).toEqual({ status: 'pending' }); // the connect state approved nothing
    expect((ctx.db.prepare("SELECT COUNT(*) AS n FROM login_requests WHERE status != 'pending'").get() as { n: number }).n).toBe(0);
    expect((await inj(ctx, 'GET', '/api/google/status', ctx.owner)).json()).toMatchObject({ connected: true, email: 'teacher@example.com' });

    // Mallory completes her own login with her own Google account: she lands in her own account,
    // and the victim's calendar connection is untouched.
    expect((await consent(ctx, mallory, 'code:mallory')).body).toContain('Signed in');
    const m = (await poll(ctx, mallory)).json() as SignedIn;
    expect(m.ownerId).not.toBe(victimId);
    expect((await inj(ctx, 'GET', '/api/google/status', ctx.owner)).json()).toMatchObject({ connected: true, email: 'teacher@example.com' });
    expect((await inj(ctx, 'GET', '/api/google/status', m.token)).json()).toMatchObject({ connected: true, email: 'mallory@example.com' });
    expect((await inj(ctx, 'GET', '/api/workshops', m.token)).json()).toEqual([]);
    const rows = ctx.db.prepare('SELECT owner_id, email FROM google_accounts ORDER BY email').all();
    expect(rows).toEqual([{ owner_id: m.ownerId, email: 'mallory@example.com' }, { owner_id: victimId, email: 'teacher@example.com' }]);
  });

  it('rate-limits starting sign-ins per IP', async () => {
    ctx = await setup({ config: googleConfig });
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await inj(ctx, 'POST', '/api/auth/google/start', undefined, {})).statusCode);
    expect(codes.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(codes.at(-1)).toBe(429);
    ctx.clock.advance(61_000);
    expect((await inj(ctx, 'POST', '/api/auth/google/start', undefined, {})).statusCode).toBe(200);
  });

  it('rate-limits polling per IP', async () => {
    ctx = await setup({ config: googleConfig });
    const l = await startLogin(ctx);
    let last = 0;
    for (let i = 0; i < 125; i++) last = (await poll(ctx, { requestId: l.requestId, pollSecret: 'y'.repeat(43) })).statusCode;
    expect(last).toBe(429);
  });

  it('signs in even if Calendar access was not granted, and says the calendar is not connected', async () => {
    const g = new FakeGoogle();
    g.scope = 'openid email';
    ctx = await setup({ config: googleConfig, googleFetch: g.fetch });
    const l = await startLogin(ctx);
    const cb = await consent(ctx, l);
    expect(cb.body).toContain('Signed in');
    expect(cb.body).toContain('calendar is not connected');
    const s = (await poll(ctx, l)).json() as SignedIn;
    expect((await inj(ctx, 'GET', '/api/google/status', s.token)).json()).toMatchObject({ connected: false });
  });
});

/* ------------------------------------------------------------------ allowlist */

describe('STAGEHAND_ALLOWED_EMAILS', () => {
  it('rejects other Google accounts with a clear page and a denied poll; allowed emails match case-insensitively', async () => {
    const g = new FakeGoogle();
    g.users.eve = { sub: 'sub-eve', email: 'eve@example.com', email_verified: true };
    g.users.loud = { sub: 'sub-loud', email: 'Teacher.Two@Example.com', email_verified: true };
    g.users.unverified = { sub: 'sub-unv', email: 'teacher.two@example.com', email_verified: false };
    ctx = await setup({ config: { ...googleConfig, allowedEmails: ['teacher.two@example.com'] }, googleFetch: g.fetch });
    const accountsBefore = (ctx.db.prepare('SELECT COUNT(*) AS n FROM owners').get() as { n: number }).n;

    const l = await startLogin(ctx);
    const cb = await consent(ctx, l, 'code:eve');
    expect(cb.body).toContain('Not signed in');
    expect(cb.body).toContain('not allowed');
    const p = (await poll(ctx, l)).json();
    expect(p.status).toBe('denied');
    expect(p.message).toMatch(/not allowed/);
    expect(p.token).toBeUndefined();

    // An unverified address that merely claims the allowed email is refused too.
    const u = await startLogin(ctx);
    expect((await consent(ctx, u, 'code:unverified')).body).toContain('not allowed');
    expect((await poll(ctx, u)).json().status).toBe('denied');

    expect((ctx.db.prepare('SELECT COUNT(*) AS n FROM owners').get() as { n: number }).n).toBe(accountsBefore);
    expect((ctx.db.prepare('SELECT COUNT(*) AS n FROM google_accounts').get() as { n: number }).n).toBe(0);

    const ok = await signIn(ctx, 'code:loud');
    expect(ok.email).toBe('Teacher.Two@Example.com');
  });

  it('parses the env list', async () => {
    const { loadConfig } = await import('../src/config.js');
    expect(loadConfig({ STAGEHAND_ALLOWED_EMAILS: ' A@x.org, b@Y.org ,, ' }).allowedEmails).toEqual(['a@x.org', 'b@y.org']);
    expect(loadConfig({}).allowedEmails).toEqual([]);
    expect(loadConfig({}).ai.accountDailyTokenBudget).toBe(2_000_000);
    expect(loadConfig({ STAGEHAND_AI_ACCOUNT_DAILY_TOKEN_BUDGET: '0' }).ai.accountDailyTokenBudget).toBe(0);
  });
});

/* ------------------------------------------------ accounts: claim and isolate */

describe('accounts', () => {
  it('the first Google sign-in with the email of the connected calendar claims the existing local account', async () => {
    const g = new FakeGoogle();
    ctx = await setup({ config: googleConfig, googleFetch: g.fetch });
    const legacy = (await inj(ctx, 'GET', '/api/me', ctx.owner)).json().ownerId as string;
    // The existing user had connected their calendar from the dashboard.
    const connectUrl = new URL((await inj(ctx, 'POST', '/api/google/connect', ctx.owner)).json().authUrl);
    await ctx.app.fastify.inject({ url: `/api/google/callback?state=${connectUrl.searchParams.get('state')}&code=good-code` });
    await ctx.app.calendar.drain();
    expect((await inj(ctx, 'GET', '/api/me', ctx.owner)).json().email).toBe('teacher@example.com');

    const phone = await signIn(ctx, 'good-code', 'Phone');
    expect(phone.ownerId).toBe(legacy);
    expect(phone.workshopId).toBe(ctx.workshop.workshop.id);
    const list = (await inj(ctx, 'GET', '/api/workshops', phone.token)).json() as WorkshopSummary[];
    expect(list.map((w) => w.workshop.title)).toEqual(['Intro to Deploys']); // workshops preserved
    expect((await inj(ctx, 'GET', `/api/sessions/${ctx.sessionId}/snapshot`, phone.token)).statusCode).toBe(200);
    expect(ctx.db.prepare('SELECT id, google_sub, email FROM owners').all()).toEqual([{ id: legacy, google_sub: 'sub-teacher', email: 'teacher@example.com' }]);

    // Nobody was signed out: the old owner token, the old phone and the extension keep working.
    expect((await inj(ctx, 'GET', '/api/workshops', ctx.owner)).statusCode).toBe(200);
    expect((await inj(ctx, 'GET', '/api/workshops', ctx.pluginToken)).statusCode).toBe(200);
    expect((await inj(ctx, 'POST', '/api/ingest/heartbeat', ctx.extToken, hb)).statusCode).toBe(200);

    // Signing in again (a second phone) lands in the same account and revokes nothing.
    const tablet = await signIn(ctx, 'good-code', 'Tablet');
    expect(tablet.ownerId).toBe(legacy);
    expect(tablet.clientId).not.toBe(phone.clientId);
    expect((await inj(ctx, 'GET', '/api/me', phone.token)).statusCode).toBe(200);
    const devices = (await inj(ctx, 'GET', '/api/clients', tablet.token)).json() as PairedClient[];
    expect(devices.filter((d) => d.revokedAt === null).map((d) => d.label).sort()).toEqual(['Phone', 'Tablet', 'test extension', 'test plugin']);

    // Signing out revokes only that device.
    expect((await inj(ctx, 'POST', '/api/auth/logout', tablet.token)).statusCode).toBe(200);
    expect((await inj(ctx, 'GET', '/api/me', tablet.token)).statusCode).toBe(401);
    expect((await inj(ctx, 'GET', '/api/me', phone.token)).statusCode).toBe(200);
    expect((await inj(ctx, 'GET', '/api/me', ctx.pluginToken)).statusCode).toBe(200);
    expect((await inj(ctx, 'GET', '/api/me', ctx.owner)).statusCode).toBe(200);
  });

  it('does not claim on an unverified email, a different email, or without a connected calendar', async () => {
    const g = new FakeGoogle();
    g.users.fake = { sub: 'sub-fake', email: 'teacher@example.com', email_verified: false };
    g.users.other = { sub: 'sub-other', email: 'other@example.com', email_verified: true };
    ctx = await setup({ config: googleConfig, googleFetch: g.fetch });
    const legacy = (await inj(ctx, 'GET', '/api/me', ctx.owner)).json().ownerId as string;
    // No calendar connected yet: even the right email gets a fresh account (nothing proves the data is theirs).
    const early = await signIn(ctx, 'code:other');
    expect(early.ownerId).not.toBe(legacy);
    const connectUrl = new URL((await inj(ctx, 'POST', '/api/google/connect', ctx.owner)).json().authUrl);
    await ctx.app.fastify.inject({ url: `/api/google/callback?state=${connectUrl.searchParams.get('state')}&code=good-code` });
    const fake = await signIn(ctx, 'code:fake');
    expect(fake.ownerId).not.toBe(legacy);
    expect((await inj(ctx, 'GET', '/api/workshops', fake.token)).json()).toEqual([]);
    expect((ctx.db.prepare('SELECT google_sub FROM owners WHERE id = ?').get(legacy) as { google_sub: string | null }).google_sub).toBeNull();
  });

  it('a second Google account gets an empty account and can reach nothing of the first', async () => {
    const g = new FakeGoogle();
    g.users.bob = { sub: 'sub-bob', email: 'bob@example.com', email_verified: true };
    g.events = [event('wsA', 'Workshop: Alice only')];
    ctx = await setup({ config: googleConfig, googleFetch: g.fetch, llm: llm() });
    const url = await listen(ctx);

    // Account A: Alice (the default fake user), with a workshop, chat, materials, a calendar candidate and devices.
    const a = await signIn(ctx, 'good-code', 'Alice phone');
    const aw = await newWorkshop(ctx, a.token, 'Alice workshop');
    const aWid = aw.workshop.id;
    const aSid = aw.currentSession!.id;
    const aExtCode = (await inj(ctx, 'POST', '/api/pairing-codes', a.token, { kind: 'extension' })).json().code as string;
    const aExt = (await inj(ctx, 'POST', '/api/pair', undefined, { code: aExtCode, kind: 'extension' })).json().token as string;
    expect((await inj(ctx, 'POST', '/api/ingest/batch', aExt, batch('private to Alice: no sound', 'a1'))).json().sessionId).toBe(aSid);
    const aCtx = (await inj(ctx, 'POST', `/api/workshops/${aWid}/context/sources`, a.token, { kind: 'note', title: 'Alice notes', text: 'secret plan' })).json() as WorkshopContext;
    const aSource = aCtx.sources[0]!.id;
    await ctx.app.context.drain();
    expect(((await inj(ctx, 'GET', '/api/calendar/candidates', a.token)).json() as CalendarCandidate[]).map((c) => c.eventId)).toEqual(['wsA']);
    ctx.db.prepare("INSERT INTO outbox (id, workshop_id, session_id, alert_id, text, status, attempts, created_at, updated_at) VALUES ('obx_alice', ?, ?, 'alr_x', 'Alice answer', 'pending', 0, ?, ?)").run(aWid, aSid, ctx.clock.t, ctx.clock.t);

    // Account B: Bob.
    g.events = [];
    const b = await signIn(ctx, 'code:bob', 'Bob phone');
    expect(b.ownerId).not.toBe(a.ownerId);
    expect(b).toMatchObject({ email: 'bob@example.com', workshopId: null });
    const bExtCode = (await inj(ctx, 'POST', '/api/pairing-codes', b.token, { kind: 'extension' })).json().code as string;
    const bExt = (await inj(ctx, 'POST', '/api/pair', undefined, { code: bExtCode, kind: 'extension', label: 'Bob chrome' })).json().token as string;

    // Bob starts empty.
    expect((await inj(ctx, 'GET', '/api/workshops', b.token)).json()).toEqual([]);
    expect((await inj(ctx, 'GET', '/api/calendar/candidates', b.token)).json()).toEqual([]);
    expect((await inj(ctx, 'GET', '/api/active-workshop', b.token)).json()).toEqual({ workshopId: null, workshopTitle: null });
    expect(((await inj(ctx, 'GET', '/api/clients', b.token)).json() as PairedClient[]).map((d) => d.label).sort()).toEqual(['Bob chrome', 'Bob phone']);
    expect((await inj(ctx, 'GET', '/api/google/status', b.token)).json()).toMatchObject({ connected: true, email: 'bob@example.com' });

    // Every read, write and delete of Alice's data with Bob's app token is "not found".
    const aClients = (await inj(ctx, 'GET', '/api/clients', a.token)).json() as PairedClient[];
    const attempts: [string, string, Body?][] = [
      ['GET', `/api/workshops/${aWid}`],
      ['PATCH', `/api/workshops/${aWid}`, { title: 'pwned' }],
      ['DELETE', `/api/workshops/${aWid}`],
      ['POST', `/api/workshops/${aWid}/sessions`, {}],
      ['POST', `/api/workshops/${aWid}/pairing-codes`, { kind: 'plugin' }],
      ['GET', `/api/workshops/${aWid}/clients`],
      ['GET', `/api/workshops/${aWid}/context`],
      ['POST', `/api/workshops/${aWid}/context/sources`, { kind: 'note', title: 'x', text: 'y' }],
      ['DELETE', `/api/workshops/${aWid}/context/sources/${aSource}`],
      ['POST', `/api/workshops/${aWid}/context/rebuild`, {}],
      ['GET', `/api/sessions/${aSid}/snapshot`],
      ['GET', `/api/sessions/${aSid}/messages`],
      ['GET', `/api/sessions/${aSid}/export`],
      ['GET', `/api/sessions/${aSid}/metrics`],
      ['DELETE', `/api/sessions/${aSid}/messages`],
      ['POST', `/api/sessions/${aSid}/actions`, { clientActionId: 'act-12345678', type: 'start' }],
      ['POST', '/api/active-workshop', { workshopId: aWid }],
      ['POST', '/api/calendar/candidates/wsA/import', {}],
      ['POST', '/api/calendar/candidates/wsA/ignore', {}],
      ...aClients.map((c): [string, string, Body?] => ['POST', `/api/clients/${c.id}/revoke`, {}]),
    ];
    for (const [method, path, body] of attempts) {
      const r = await inj(ctx, method, path, b.token, body);
      expect(r.statusCode, `${method} ${path}`).toBe(404);
      expect(r.body, `${method} ${path}`).not.toMatch(/Alice|secret plan/);
    }
    // Bob's own workshop in the same source-id space: Alice's material cannot be deleted through it either.
    const bw = await newWorkshop(ctx, b.token, 'Bob workshop');
    expect((await inj(ctx, 'DELETE', `/api/workshops/${bw.workshop.id}/context/sources/${aSource}`, b.token)).statusCode).toBe(404);

    // Bob's extension ingests into Bob's workshop only, and cannot see or resolve Alice's outbox.
    expect((await inj(ctx, 'POST', '/api/ingest/batch', bExt, batch('hello from Bob', 'b1'))).json().sessionId).toBe(bw.currentSession!.id);
    expect((await inj(ctx, 'POST', '/api/ingest/heartbeat', bExt, hb)).json()).toMatchObject({ workshopId: bw.workshop.id, outboxPending: 0 });
    expect((await inj(ctx, 'GET', '/api/ingest/outbox', bExt)).json()).toEqual({ items: [] });
    expect((await inj(ctx, 'POST', '/api/ingest/outbox/obx_alice/result', bExt, { ok: true })).statusCode).toBe(404);
    expect((ctx.db.prepare("SELECT status FROM outbox WHERE id = 'obx_alice'").get() as { status: string }).status).toBe('pending');
    // …while Alice's extension still gets it.
    expect(((await inj(ctx, 'GET', '/api/ingest/outbox', aExt)).json() as { items: { id: string }[] }).items.map((i) => i.id)).toEqual(['obx_alice']);

    // WebSocket: Alice's workshop is refused; following ("") shows Bob's own workshop only.
    const refused = await hello(url, b.token, aWid);
    expect(await refused.closed).toBe(4403);
    expect(refused.frames.some((f) => f.type === 'snapshot')).toBe(false);
    const follow = await hello(url, b.token, '');
    expect(lastSnapshot(follow)?.workshop.id).toBe(bw.workshop.id);
    // Activity in Alice's account never reaches Bob's socket.
    await inj(ctx, 'POST', `/api/sessions/${aSid}/actions`, a.token, { clientActionId: 'act-alice-001', type: 'start' });
    await inj(ctx, 'POST', '/api/ingest/batch', aExt, batch('Alice chat again', 'a2'));
    await new Promise((r) => setTimeout(r, 400));
    expect(follow.frames.filter((f) => f.type === 'snapshot').every((f) => f.snapshot!.workshop.id === bw.workshop.id)).toBe(true);
    expect(JSON.stringify(follow.frames)).not.toMatch(/Alice/);

    // Bob's codes pair into Bob's account; Alice's data is exactly as she left it.
    const code = (await inj(ctx, 'POST', '/api/pairing-codes', b.token, { kind: 'plugin' })).json().code as string;
    const second = (await inj(ctx, 'POST', '/api/pair', undefined, { code, kind: 'plugin' })).json().token as string;
    expect((await inj(ctx, 'GET', '/api/me', second)).json().ownerId).toBe(b.ownerId);
    const aAfter = (await inj(ctx, 'GET', '/api/workshops', a.token)).json() as WorkshopSummary[];
    expect(aAfter.map((w) => w.workshop.title)).toEqual(['Alice workshop']);
    expect((await inj(ctx, 'GET', `/api/sessions/${aSid}/messages`, a.token)).json()).toHaveLength(2);
    expect(((await inj(ctx, 'GET', `/api/workshops/${aWid}/context`, a.token)).json() as WorkshopContext).sources).toHaveLength(1);
    expect(((await inj(ctx, 'GET', '/api/clients', a.token)).json() as PairedClient[]).every((c) => c.revokedAt === null)).toBe(true);
    expect((await inj(ctx, 'GET', '/api/google/status', a.token)).json()).toMatchObject({ email: 'teacher@example.com' });

    // Disconnecting Bob's calendar leaves Alice's connected, and Bob can still sign in.
    expect((await inj(ctx, 'POST', '/api/google/disconnect', b.token)).statusCode).toBe(200);
    expect((await inj(ctx, 'GET', '/api/google/status', a.token)).json()).toMatchObject({ connected: true });
    expect((await inj(ctx, 'GET', '/api/google/status', b.token)).json()).toMatchObject({ connected: false });
    expect((await signIn(ctx, 'code:bob')).ownerId).toBe(b.ownerId);
  });
});

/* ------------------------------------------------------------- app devices */

describe('app devices (plugin-kind tokens) have full account rights', () => {
  it('create and delete workshops, scan the calendar, delete chat, manage devices, pick the socket workshop, report glasses', async () => {
    const g = new FakeGoogle();
    g.events = [event('ws1', 'Workshop: Deploy')];
    ctx = await setup({ config: googleConfig, googleFetch: g.fetch, llm: llm() });
    const url = await listen(ctx);
    const dev = await signIn(ctx, 'good-code', 'Phone');
    const t = dev.token;

    // Workshops.
    const w1 = await newWorkshop(ctx, t, 'Morning');
    const w2 = await newWorkshop(ctx, t, 'Afternoon');
    expect(((await inj(ctx, 'GET', '/api/workshops', t)).json() as WorkshopSummary[]).map((w) => w.workshop.title).sort()).toEqual(['Afternoon', 'Morning']);
    expect((await inj(ctx, 'PATCH', `/api/workshops/${w1.workshop.id}`, t, { title: 'Morning (renamed)' })).statusCode).toBe(200);
    expect((await inj(ctx, 'POST', '/api/active-workshop', t, { workshopId: w1.workshop.id })).json()).toMatchObject({ workshopId: w1.workshop.id });
    expect((await inj(ctx, 'GET', '/api/me', t)).json().workshopId).toBe(w1.workshop.id);

    // Calendar.
    const scan = await inj(ctx, 'POST', '/api/calendar/scan', t);
    expect(scan.statusCode).toBe(200);
    expect((scan.json() as CalendarScanResponse).ai).toBe('used');
    const imp = await inj(ctx, 'POST', '/api/calendar/candidates/ws1/import', t, {});
    expect(imp.statusCode).toBe(201);
    await ctx.app.context.drain();

    // Materials.
    const note = await inj(ctx, 'POST', `/api/workshops/${w1.workshop.id}/context/sources`, t, { kind: 'note', title: 'Notes', text: 'hello' });
    expect(note.statusCode).toBe(200);
    expect((await inj(ctx, 'POST', `/api/workshops/${w1.workshop.id}/context/rebuild`, t, {})).statusCode).toBe(200);
    await ctx.app.context.drain();

    // Extension pairing code, chat, and deleting it.
    const extCode = (await inj(ctx, 'POST', '/api/pairing-codes', t, { kind: 'extension' })).json().code as string;
    const ext = (await inj(ctx, 'POST', '/api/pair', undefined, { code: extCode, kind: 'extension' })).json() as { token: string; clientId: string };
    await inj(ctx, 'POST', '/api/active-workshop', t, { workshopId: w1.workshop.id });
    expect((await inj(ctx, 'POST', '/api/ingest/batch', ext.token, batch('no sound', 'k1'))).json().sessionId).toBe(w1.currentSession!.id);
    expect((await inj(ctx, 'DELETE', `/api/sessions/${w1.currentSession!.id}/messages`, t)).json()).toEqual({ deleted: 1 });

    // WebSocket with a chosen (non-active) workshop, and glasses status from this device.
    const s = await hello(url, t, w2.workshop.id);
    expect(s.frames.find((f) => f.type === 'ready')).toMatchObject({ kind: 'plugin' });
    expect(lastSnapshot(s)?.workshop.id).toBe(w2.workshop.id);
    s.ws.send(JSON.stringify({ type: 'client_status', glasses: { renderMode: 'sdk', bridge: true, connectType: 'connected', model: 'G2', batteryLevel: 80, isWearing: true, lastRenderAt: 1, lastRenderOk: true, lastRenderedAlertId: null } }));
    await new Promise((r) => setTimeout(r, 400));
    const snap = (await inj(ctx, 'GET', `/api/sessions/${w2.currentSession!.id}/snapshot`, t)).json() as Snapshot;
    expect(snap.status.plugins.find((p) => p.clientId === dev.clientId)).toMatchObject({ label: 'Phone', connected: true, glasses: { renderMode: 'sdk', model: 'G2', batteryLevel: 80 } });
    // The pinned socket stays on its workshop when another one becomes active.
    await inj(ctx, 'POST', `/api/sessions/${w1.currentSession!.id}/actions`, t, { clientActionId: 'act-start-w1', type: 'start' });
    await new Promise((r) => setTimeout(r, 400));
    expect(s.frames.filter((f) => f.type === 'snapshot').every((f) => f.snapshot!.workshop.id === w2.workshop.id)).toBe(true);

    // Devices: revoke the extension; delete a workshop.
    expect((await inj(ctx, 'POST', `/api/clients/${ext.clientId}/revoke`, t)).statusCode).toBe(200);
    expect((await inj(ctx, 'POST', '/api/ingest/heartbeat', ext.token, hb)).statusCode).toBe(401);
    expect((await inj(ctx, 'DELETE', `/api/workshops/${w2.workshop.id}`, t)).statusCode).toBe(200);
    expect((await inj(ctx, 'GET', `/api/workshops/${w2.workshop.id}`, t)).statusCode).toBe(404);
    // Still no ingestion with an app token.
    expect((await inj(ctx, 'POST', '/api/ingest/batch', t, batch('x', 'k2'))).statusCode).toBe(403);
  });

  it('"add another device": a one-time code signs in a second app device of the same account', async () => {
    ctx = await setup();
    const first = ctx.pluginToken;
    const minted = await inj(ctx, 'POST', '/api/pairing-codes', first, { kind: 'plugin' });
    expect(minted.statusCode).toBe(201);
    const { code, expiresAt } = minted.json() as { code: string; expiresAt: number };
    expect(expiresAt).toBe(ctx.clock.t + 10 * 60_000);
    // An extension cannot redeem an app code.
    expect((await inj(ctx, 'POST', '/api/pair', undefined, { code, kind: 'extension' })).json().error).toBe('wrong_kind');
    const paired = await inj(ctx, 'POST', '/api/pair', undefined, { code, kind: 'plugin' });
    expect(paired.statusCode).toBe(200);
    const second = paired.json() as { token: string; clientId: string; kind: string; workshopId: string };
    expect(second).toMatchObject({ kind: 'plugin', workshopId: ctx.workshop.workshop.id });
    expect((await inj(ctx, 'POST', '/api/pair', undefined, { code, kind: 'plugin' })).json().error).toBe('code_used');

    const meFirst = (await inj(ctx, 'GET', '/api/me', first)).json();
    const meSecond = (await inj(ctx, 'GET', '/api/me', second.token)).json();
    expect(meSecond).toMatchObject({ kind: 'plugin', role: 'app', ownerId: meFirst.ownerId, label: 'Stagehand app' }); // sensible default label
    expect(meSecond.clientId).not.toBe(meFirst.clientId);

    // Full rights on the same account.
    const w = await newWorkshop(ctx, second.token, 'Made on the second phone');
    expect((await inj(ctx, 'GET', `/api/workshops/${w.workshop.id}`, first)).statusCode).toBe(200);
    expect((await inj(ctx, 'DELETE', `/api/sessions/${ctx.sessionId}/messages`, second.token)).statusCode).toBe(200);
    expect((await inj(ctx, 'DELETE', `/api/workshops/${w.workshop.id}`, second.token)).statusCode).toBe(200);
    const again = await inj(ctx, 'POST', '/api/pairing-codes', second.token, { kind: 'extension' });
    expect(again.statusCode).toBe(201);

    // Codes expire.
    const stale = (await inj(ctx, 'POST', '/api/pairing-codes', first, { kind: 'plugin' })).json().code as string;
    ctx.clock.advance(10 * 60_000 + 1);
    expect((await inj(ctx, 'POST', '/api/pair', undefined, { code: stale, kind: 'plugin' })).json().error).toBe('code_expired');

    // Signing the second device out leaves the first signed in.
    expect((await inj(ctx, 'POST', '/api/auth/logout', second.token)).statusCode).toBe(200);
    expect((await inj(ctx, 'GET', '/api/me', second.token)).statusCode).toBe(401);
    expect((await inj(ctx, 'GET', '/api/me', first)).statusCode).toBe(200);
    expect((await inj(ctx, 'GET', '/api/me', ctx.owner)).statusCode).toBe(200);
  });
});

/* ---------------------------------------------------------------- setup code */

describe('setup code (servers without Google)', () => {
  it('redeems the CLI code into an app-device token, once', async () => {
    ctx = await setup();
    const account = ensureOwner(ctx.db);
    const { code } = createOwnerLoginCode(ctx.db, account, ctx.clock.t);
    const r = await inj(ctx, 'POST', '/api/auth/setup-code', undefined, { code: code.toLowerCase().replace('-', ''), label: 'My phone' });
    expect(r.statusCode).toBe(200);
    const s = r.json() as SignedIn & { kind: string; workshopTitle: string };
    expect(s).toMatchObject({ kind: 'plugin', ownerId: account, email: null, workshopId: ctx.workshop.workshop.id, workshopTitle: 'Intro to Deploys' });
    expect((await inj(ctx, 'GET', '/api/me', s.token)).json()).toMatchObject({ kind: 'plugin', role: 'app', clientId: s.clientId, label: 'My phone', email: null });
    expect((await newWorkshop(ctx, s.token, 'From the phone')).workshop.title).toBe('From the phone');
    // Single use, for either endpoint.
    expect((await inj(ctx, 'POST', '/api/auth/setup-code', undefined, { code })).json().error).toBe('code_used');
    expect((await inj(ctx, 'POST', '/api/auth/owner-login', undefined, { code })).json().error).toBe('code_used');
    // Expiry and the default label.
    const { code: c2 } = createOwnerLoginCode(ctx.db, account, ctx.clock.t);
    const { code: c3 } = createOwnerLoginCode(ctx.db, account, ctx.clock.t);
    const d = (await inj(ctx, 'POST', '/api/auth/setup-code', undefined, { code: c2 })).json() as SignedIn;
    expect((await inj(ctx, 'GET', '/api/me', d.token)).json().label).toBe('Stagehand app');
    ctx.clock.advance(15 * 60_000 + 1);
    expect((await inj(ctx, 'POST', '/api/auth/setup-code', undefined, { code: c3 })).json().error).toBe('code_expired');
    expect((await inj(ctx, 'POST', '/api/auth/setup-code', undefined, { code: 'ZZZZZ-ZZZZZ' })).statusCode).toBe(401);
  });

  it('owner-login still returns an owner token with full rights (backward compatible)', async () => {
    ctx = await setup();
    const { code } = createOwnerLoginCode(ctx.db, ensureOwner(ctx.db), ctx.clock.t);
    const r = (await inj(ctx, 'POST', '/api/auth/owner-login', undefined, { code })).json() as { token: string; ownerId: string; expiresAt: number };
    expect(r.token).toMatch(/^sho_/);
    expect((await inj(ctx, 'GET', '/api/me', r.token)).json()).toMatchObject({ kind: 'owner', role: 'app', clientId: null, label: null, workshopId: ctx.workshop.workshop.id });
    // Logging an owner token out revokes just that token.
    expect((await inj(ctx, 'POST', '/api/auth/logout', r.token)).statusCode).toBe(200);
    expect((await inj(ctx, 'GET', '/api/me', r.token)).statusCode).toBe(401);
    expect((await inj(ctx, 'GET', '/api/me', ctx.owner)).statusCode).toBe(200);
  });

  it('rate-limits setup-code attempts', async () => {
    ctx = await setup();
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await inj(ctx, 'POST', '/api/auth/setup-code', undefined, { code: 'AAAAA-BBBBB' })).statusCode;
    expect(last).toBe(429);
  });

  it('on first start without Google and without any signed-in app, logs one setup code that works', async () => {
    const { openDb } = await import('../src/db.js');
    const db = openDb(':memory:');
    extraApp = await buildApp({ config: testConfig(), db, ticker: false });
    const first = extraApp.logSetupCodeIfNeeded();
    expect(first?.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{6}$/);
    const r = await extraApp.fastify.inject({ method: 'POST', url: '/api/auth/setup-code', payload: { code: first!.code } });
    expect(r.statusCode).toBe(200);
    // Someone is signed in now: no more codes in the log.
    expect(extraApp.logSetupCodeIfNeeded()).toBeNull();
    // After that device signs out, the next start offers a code again.
    await extraApp.fastify.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${r.json().token}` } });
    expect(extraApp.logSetupCodeIfNeeded()).not.toBeNull();
    await extraApp.close();
    // With Google configured the app shows "Sign in with Google" instead; no code is minted.
    extraApp = await buildApp({ config: testConfig(googleConfig), db: openDb(':memory:'), ticker: false });
    expect(extraApp.logSetupCodeIfNeeded()).toBeNull();
  });
});

/* -------------------------------------------- tokens issued before this change */

describe('migration 005 keeps existing sign-ins', () => {
  it('old owner and old phone tokens keep working without re-pairing, now with full rights', async () => {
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
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec(readFileSync(new URL('../migrations/004_account_devices.sql', import.meta.url), 'utf8'));
    db.prepare('INSERT INTO schema_migrations VALUES (?, 0)').run('004_account_devices.sql');
    db.exec('PRAGMA foreign_keys = ON;');
    const far = 9_999_999_999_999;
    const tok = { owner: 'sho_' + 'o'.repeat(43), phone: 'shp_' + 'p'.repeat(43), ext: 'she_' + 'e'.repeat(43) };
    db.exec("INSERT INTO owners (id, created_at) VALUES ('own_old', 1)");
    db.exec(`INSERT INTO workshops (id, owner_id, title, total_duration_sec, sections_json, settings_json, created_at, updated_at) VALUES ('wks_old', 'own_old', 'Old workshop', 600, '[]', '{}', 1, 1)`);
    db.exec(`INSERT INTO paired_clients (id, owner_id, kind, label, created_at, expires_at) VALUES ('cli_phone', 'own_old', 'plugin', 'Old phone', 1, ${far}), ('cli_ext', 'own_old', 'extension', 'Old chrome', 1, ${far})`);
    const ins = db.prepare('INSERT INTO tokens (token_hash, kind, owner_id, workshop_id, client_id, created_at, expires_at) VALUES (?, ?, ?, NULL, ?, 1, ?)');
    ins.run(hashSecret(tok.owner), 'owner', 'own_old', null, far);
    ins.run(hashSecret(tok.phone), 'plugin', 'own_old', 'cli_phone', far);
    ins.run(hashSecret(tok.ext), 'extension', 'own_old', 'cli_ext', far);
    db.exec(`INSERT INTO oauth_states (state_hash, owner_id, code_verifier, expires_at) VALUES ('stale', 'own_old', 'v', ${far})`);
    db.exec(`INSERT INTO google_accounts (owner_id, email, scopes, refresh_token_enc, created_at, updated_at) VALUES ('own_old', 'teacher@example.com', '', 'enc', 1, 1)`);

    expect(migrate(db)).toEqual(['005_accounts_google_login.sql']);
    expect(db.prepare('SELECT id, google_sub, email FROM owners').all()).toEqual([{ id: 'own_old', google_sub: null, email: null }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM oauth_states').get()).toEqual({ n: 0 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    extraApp = await buildApp({ config: testConfig(), db, ticker: false });
    const call = (method: string, url: string, token: string, payload?: Body) =>
      extraApp!.fastify.inject({ method: method as 'GET', url, headers: { authorization: `Bearer ${token}` }, payload });
    expect((await call('GET', '/api/me', tok.owner)).json()).toMatchObject({ kind: 'owner', role: 'app', ownerId: 'own_old', email: 'teacher@example.com' });
    expect((await call('GET', '/api/me', tok.phone)).json()).toMatchObject({ kind: 'plugin', role: 'app', ownerId: 'own_old', clientId: 'cli_phone', label: 'Old phone', workshopId: 'wks_old' });
    expect((await call('GET', '/api/me', tok.ext)).json()).toMatchObject({ kind: 'extension', role: 'extension' });
    for (const t of [tok.owner, tok.phone]) {
      expect(((await call('GET', '/api/workshops', t)).json() as WorkshopSummary[]).map((w) => w.workshop.title)).toContain('Old workshop');
      expect((await call('POST', '/api/workshops', t, { title: `New by ${t.slice(0, 3)}`, totalDurationSec: 600, sections: [] })).statusCode).toBe(201);
      expect((await call('POST', '/api/pairing-codes', t, { kind: 'plugin' })).statusCode).toBe(201);
      expect((await call('GET', '/api/clients', t)).json()).toHaveLength(2);
    }
    expect((await call('POST', '/api/ingest/heartbeat', tok.ext, hb)).statusCode).toBe(200);
    expect((await call('GET', '/api/workshops', tok.ext)).statusCode).toBe(403);
    // Someone is signed in, so no setup code is offered.
    expect(extraApp.logSetupCodeIfNeeded()).toBeNull();
    await extraApp.close();
    extraApp = null;
    db.close();
  });
});

/* ------------------------------------------------------------ AI budget */

describe('per-account daily AI budget', () => {
  it('degrades every AI feature for that account only, and resets the next UTC day', async () => {
    const g = new FakeGoogle();
    g.users.bob = { sub: 'sub-bob', email: 'bob@example.com', email_verified: true };
    g.events = [event('ws1', 'Workshop: Deploy')];
    const l = llm(); // every call "uses" 1,100 tokens
    const classifier = new ScriptedClassifier((input: AiInput) => ({
      results: input.messages.map((m) => ({ message_id: m.id, category: 'blocker', cluster_id: null, new_cluster_key: 'deploy403' })),
      new_clusters: [{ key: 'deploy403', kind: 'blocker', label: 'Deploy fails with 403' }],
    }));
    ctx = await setup({
      config: { ...googleConfig, ai: { accountDailyTokenBudget: 1000 } as never },
      googleFetch: g.fetch,
      llm: l,
      classifier,
    });
    const a = ctx.owner;
    const wid = ctx.workshop.workshop.id;
    const aiStatus = async () => (await ctx!.snapshot()).status.ai;
    expect(await aiStatus()).toMatchObject({ mode: 'ai', accountTokensUsed: 0, accountTokenBudget: 1000 });

    // One brief (1,100 tokens) takes the account over its 1,000-token day.
    await inj(ctx, 'POST', `/api/workshops/${wid}/context/sources`, a, { kind: 'note', title: 'Deploy slides', text: 'If deploy returns 403, run vercel login.' });
    await ctx.app.context.drain();
    expect(((await inj(ctx, 'GET', `/api/workshops/${wid}/context`, a)).json() as WorkshopContext).brief).toContain('vercel login');
    expect(l.calls.filter((c) => c.task === 'write_brief')).toHaveLength(1);

    // Chat classification: labelled fallback, the classifier is not called.
    expect(await aiStatus()).toMatchObject({ mode: 'fallback', accountTokensUsed: 1100, accountTokenBudget: 1000 });
    expect((await aiStatus()).reason).toMatch(/Daily AI budget for this account reached/);
    await ctx.ingest([
      { author: 'Ana', text: 'deploy fails with 403 forbidden' },
      { author: 'Ben', text: 'I get a 403 error when I run deploy' },
      { author: 'Cy', text: 'stuck on deploy, 403 here too' },
    ]);
    expect(classifier.calls).toHaveLength(0);

    // Answer drafts: no_answer with the reason (the alert itself is still raised by the fallback grouping).
    await ctx.app.answers.drain();
    const alert = (await ctx.snapshot()).alerts.find((x) => x.category === 'shared_blocker')!;
    expect(alert).toBeTruthy();
    expect(alert.answer).toMatchObject({ status: 'no_answer' });
    expect(alert.answer!.reason).toMatch(/Daily AI budget for this account reached/);
    await ctx.action({ type: 'request_answer', alertId: alert.id });
    await ctx.app.answers.drain();
    expect((await ctx.snapshot()).alerts.find((x) => x.id === alert.id)!.answer).toMatchObject({ status: 'no_answer' });
    expect(l.calls.filter((c) => c.task === 'draft_answer')).toHaveLength(0);

    // Briefs: the old brief stays, with an explanation instead of a rewrite.
    await inj(ctx, 'POST', `/api/workshops/${wid}/context/sources`, a, { kind: 'note', title: 'More', text: 'more notes' });
    await ctx.app.context.drain();
    const c2 = (await inj(ctx, 'GET', `/api/workshops/${wid}/context`, a)).json() as WorkshopContext;
    expect(c2).toMatchObject({ status: 'ready' });
    expect(c2.error).toMatch(/Daily AI budget for this account reached/);
    expect(c2.brief).toContain('vercel login');
    expect(l.calls.filter((c) => c.task === 'write_brief')).toHaveLength(1);

    // Calendar: events are listed, Claude is not used.
    const connectUrl = new URL((await inj(ctx, 'POST', '/api/google/connect', a)).json().authUrl);
    await ctx.app.fastify.inject({ url: `/api/google/callback?state=${connectUrl.searchParams.get('state')}&code=good-code` });
    await ctx.app.calendar.drain();
    const scan = (await inj(ctx, 'POST', '/api/calendar/scan', a)).json() as CalendarScanResponse;
    expect(scan).toMatchObject({ ai: 'unavailable', scannedEvents: 1 });
    expect(scan.aiReason).toMatch(/Daily AI budget for this account reached/);
    expect(scan.candidates.map((c) => c.status)).toEqual(['pending']);
    expect(l.calls.filter((c) => c.task === 'detect_workshops' || c.task === 'propose_agenda')).toHaveLength(0);

    // Another account on the same server is unaffected.
    g.events = [];
    const b = await signIn(ctx, 'code:bob');
    g.events = [event('ws1', 'Workshop: Deploy')];
    const bw = await newWorkshop(ctx, b.token, 'Bob workshop');
    await inj(ctx, 'POST', `/api/workshops/${bw.workshop.id}/context/sources`, b.token, { kind: 'note', title: 'Bob notes', text: 'x' });
    await ctx.app.context.drain();
    expect(((await inj(ctx, 'GET', `/api/workshops/${bw.workshop.id}/context`, b.token)).json() as WorkshopContext).brief).toContain('vercel login');
    const bSnap = (await inj(ctx, 'GET', `/api/sessions/${bw.currentSession!.id}/snapshot`, b.token)).json() as Snapshot;
    expect(bSnap.status.ai.accountTokensUsed).toBe(1100); // Bob's own brief, nothing of account A's usage

    // Usage is kept per account per UTC day.
    const rows = ctx.db.prepare('SELECT owner_id, day, tokens FROM ai_usage ORDER BY tokens').all() as { owner_id: string; day: string; tokens: number }[];
    const day = new Date(ctx.clock.t).toISOString().slice(0, 10);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.owner_id !== b.ownerId)).toMatchObject({ day, tokens: 1100 });
    expect(rows.find((r) => r.owner_id === b.ownerId)).toMatchObject({ day, tokens: 1100 });

    // Next UTC day: AI is back for account A.
    ctx.clock.advance(24 * 3600_000);
    expect(await aiStatus()).toMatchObject({ mode: 'ai', accountTokensUsed: 0 });
    const scan2 = (await inj(ctx, 'POST', '/api/calendar/scan', a)).json() as CalendarScanResponse;
    expect(scan2.ai).toBe('used');
    expect(scan2.candidates.map((c) => c.status)).toEqual(['suggested']);
  });

  it('0 means unlimited, and the per-session budget still applies', async () => {
    const l = llm();
    const classifier = new ScriptedClassifier((input: AiInput) => ({
      results: input.messages.map((m) => ({ message_id: m.id, category: 'blocker', cluster_id: null, new_cluster_key: 'deploy403' })),
      new_clusters: [{ key: 'deploy403', kind: 'blocker', label: 'Deploy fails with 403' }],
    }));
    ctx = await setup({ config: { ai: { accountDailyTokenBudget: 0, sessionTokenBudget: 5000 } as never }, llm: l, classifier });
    const wid = ctx.workshop.workshop.id;
    for (const title of ['One', 'Two', 'Three']) {
      await inj(ctx, 'POST', `/api/workshops/${wid}/context/sources`, ctx.owner, { kind: 'note', title, text: 'notes' });
      await ctx.app.context.drain();
    }
    expect(l.calls.filter((c) => c.task === 'write_brief')).toHaveLength(3);
    const ai = (await ctx.snapshot()).status.ai;
    expect(ai).toMatchObject({ mode: 'ai', accountTokensUsed: 3300, accountTokenBudget: 0, tokenBudget: 5000 });
    // With budget left, ambiguous chat does go to the classifier (the counterpart of the test above).
    await ctx.ingest([{ author: 'Ana', text: 'deploy fails with 403 forbidden' }, { author: 'Ben', text: 'I get a 403 error when I run deploy' }]);
    expect(classifier.calls.length).toBeGreaterThan(0);
    expect((await ctx.snapshot()).status.ai.accountTokensUsed).toBe(3300 + 150 * classifier.calls.length);
    // Spend the session budget: the existing per-session fallback kicks in.
    ctx.db.prepare('UPDATE sessions SET ai_tokens_used = 5000 WHERE id = ?').run(ctx.sessionId);
    const after = (await ctx.snapshot()).status.ai;
    expect(after.mode).toBe('fallback');
    expect(after.reason).toMatch(/budget for this session/);
  });
});

/* ------------------------------------------------------- calendar connect hint */

describe('GoogleStatus.redirectReachable', () => {
  it.each([
    ['http://localhost:8787', 'localhost'],
    ['http://127.0.0.1:8790', 'localhost'],
    ['https://manu-galaxy-book5pro-360.tail558501.ts.net', 'public_https'],
    ['https://stagehand.example.org', 'public_https'],
    ['http://192.168.1.4:8787', 'unsupported'],
    ['https://192.168.1.4', 'unsupported'],
    ['http://stagehand.example.org', 'unsupported'],
    ['http://laptop.local:8787', 'unsupported'],
  ])('%s → %s', async (publicUrl, expected) => {
    ctx = await setup({ config: { publicUrl } });
    const s = (await inj(ctx, 'GET', '/api/google/status', ctx.pluginToken)).json() as GoogleStatus;
    expect(s.redirectReachable).toBe(expected);
    expect(s.redirectUri).toBe(`${publicUrl}/api/google/callback`);
  });
});
