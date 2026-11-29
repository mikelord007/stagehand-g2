import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z, ZodError } from 'zod';
import {
  AddContextSourceRequest,
  CreatePairingCodeRequest,
  GoogleLoginPollRequest,
  GoogleLoginStartRequest,
  ImportCandidateRequest,
  OutboxResultRequest,
  HeartbeatRequest,
  IngestBatchRequest,
  LIMITS,
  OwnerLoginRequest,
  PairRequest,
  SessionAction,
  SetupCodeRequest,
  WorkshopInput,
  WorkshopPatch,
} from '@stagehand/shared';
import type { Config } from './config.js';
import { openDb, type DB } from './db.js';
import { Core } from './core.js';
import { LiveHub } from './live.js';
import {
  HttpError,
  RateLimiter,
  accountEmail,
  bearerFrom,
  activeWorkshopId,
  createOwnerLoginCode,
  createPairingCode,
  ensureOwner,
  hasAppSignIn,
  isApp,
  redeemOwnerLoginCode,
  redeemPairingCode,
  redeemSetupCode,
  resolveToken,
  revokeClient,
  revokeToken,
  type Principal,
} from './auth.js';
import { AnthropicClassifier, type Classifier } from './intelligence/ai.js';
import * as repo from './repo.js';
import { AnswerService, leaseOutbox, outboxResult } from './answers.js';
import { CalendarService } from './calendar.js';
import { ContextService } from './context.js';
import { GoogleError, GoogleService, type GoogleEndpoints } from './integrations/google.js';
import { SecretBox } from './integrations/secrets.js';
import { safeFetch, type WebFetcher } from './integrations/web.js';
import { AnthropicLlm, type Llm } from './intelligence/llm.js';
import { AiBudget } from './aiBudget.js';
import { proposeAgenda } from './intelligence/workshopAi.js';
import { approveLoginRequest, createLoginRequest, denyLoginRequest, pollLoginRequest, resolveGoogleAccount } from './accounts.js';

export const VERSION = '0.1.0';

export interface AppOptions {
  config: Config;
  db?: DB;
  classifier?: Classifier;
  now?: () => number;
  /** Disable the 1 s background ticker (tests drive ticks manually). */
  ticker?: boolean;
  /** LLM for calendar detection, materials brief and answer drafts (default: Anthropic). */
  llm?: Llm;
  /** Test seams for Google and web fetching. */
  googleFetch?: typeof fetch;
  googleEndpoints?: GoogleEndpoints;
  web?: WebFetcher;
  secretBox?: SecretBox;
}

export interface App {
  fastify: FastifyInstance;
  core: Core;
  live: LiveHub;
  google: GoogleService;
  context: ContextService;
  calendar: CalendarService;
  answers: AnswerService;
  /**
   * First-run help for servers without Google sign-in: if nobody can sign in yet, mints one setup code and logs it
   * (info level) with the URL to open. Returns the code, or null if it was not needed.
   */
  logSetupCodeIfNeeded(): { code: string; expiresAt: number } | null;
  close(): Promise<void>;
}

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

export async function buildApp(opts: AppOptions): Promise<App> {
  const { config } = opts;
  const db = opts.db ?? openDb(config.dbFile);
  const classifier = opts.classifier ?? new AnthropicClassifier(config.ai);
  const fastify = Fastify({
    logger:
      config.logLevel === 'silent'
        ? false
        : {
            level: config.logLevel,
            // Never log bodies (chat text) or auth headers.
            redact: ['req.headers.authorization', 'req.headers.cookie'],
            serializers: {
              req: (req: FastifyRequest) => ({ method: req.method, url: req.url.replace(/([?&](token|code|state)=)[^&]+/g, '$1[redacted]') }),
            },
          },
    bodyLimit: LIMITS.ingestBodyMaxBytes,
    trustProxy: true,
  });
  const core = new Core({
    db,
    config,
    classifier,
    now: opts.now,
    log: (msg, extra) => fastify.log.info(extra ?? {}, msg),
  });
  const live = new LiveHub(core);
  let closing = false;
  const log = (msg: string, extra?: Record<string, unknown>) => fastify.log.info(extra ?? {}, msg);
  const llm = opts.llm ?? new AnthropicLlm(config.ai);
  const web = opts.web ?? safeFetch;
  const google = new GoogleService({
    db,
    box: opts.secretBox ?? SecretBox.fromConfig(config.secretKey, config.dbFile),
    now: core.now,
    client: config.google,
    redirectUri: `${config.publicUrl}/api/google/callback`,
    fetch: opts.googleFetch,
    endpoints: opts.googleEndpoints,
  });
  const notifyWorkshop = (wid: string) => {
    const cur = repo.currentSession(db, wid);
    if (cur) core.changed(cur.session.id);
  };
  const budget = new AiBudget(db, core.now, config.ai.accountDailyTokenBudget);
  const context = new ContextService({ db, llm, now: core.now, google, web, fetchWebLinks: config.calendar.fetchWebLinks, budget, notifyWorkshop, log });
  const answers = new AnswerService({ db, llm, context, now: core.now, changed: (sid) => core.changed(sid), sessionTokenBudget: config.ai.sessionTokenBudget, budget, log });
  const calendar = new CalendarService({ db, core, google, context, llm, web, now: core.now, days: config.calendar.days, fetchWebLinks: config.calendar.fetchWebLinks, budget, log });
  core.answersUnavailable = (wid) => answers.unavailable(wid);
  core.onChange((sid) => answers.maybeDraft(sid));
  core.onAction((_sid, a) => {
    if (a.type === 'request_answer') void answers.draft(a.alertId);
  });

  const pairLimiter = new RateLimiter(10, 60_000);
  const loginLimiter = new RateLimiter(10, 60_000);
  const ingestLimiter = new RateLimiter(240, 60_000);
  const googleStartLimiter = new RateLimiter(10, 60_000);
  const googlePollLimiter = new RateLimiter(120, 60_000);

  await fastify.register(cors, {
    origin: config.corsOrigins === '*' ? '*' : config.corsOrigins,
    credentials: false,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type'],
    maxAge: 600,
  });
  await fastify.register(websocket, { options: { maxPayload: 16 * 1024 } });

  fastify.setErrorHandler((err: Error & { statusCode?: number; code?: string }, _req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.code, message: err.message });
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: 'invalid_request', message: err.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
    }
    if (err.statusCode === 413 || err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') return reply.status(413).send({ error: 'payload_too_large', message: 'Request body too large' });
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) return reply.status(err.statusCode).send({ error: 'bad_request', message: err.message });
    fastify.log.error({ err: { message: err.message, name: err.name } }, 'unhandled error');
    return reply.status(500).send({ error: 'internal', message: 'Internal server error' });
  });

  const auth = (kinds: Principal['kind'][]) => async (req: FastifyRequest) => {
    const p = resolveToken(db, bearerFrom(req.headers.authorization), core.now());
    if (!p) throw new HttpError(401, 'unauthorized', 'Missing, invalid, expired or revoked token');
    if (!kinds.includes(p.kind)) throw new HttpError(403, 'forbidden', 'This token cannot use this endpoint');
    req.principal = p;
  };
  /** App tokens: app devices (kind plugin) and legacy owner tokens. Full rights on their own account only. */
  const appOnly = auth(['owner', 'plugin']);
  const anyToken = auth(['owner', 'plugin', 'extension']);
  const extensionOnly = auth(['extension']);
  const P = (req: FastifyRequest) => req.principal!;
  const ip = (req: FastifyRequest) => req.ip;
  const params = (req: FastifyRequest) => req.params as Record<string, string>;

  /* ------------------------------------------------------------- meta */

  fastify.get('/api/health', async () => {
    return {
      ok: true,
      version: VERSION,
      time: core.now(),
      ai: { mode: classifier.available ? 'ai' : 'fallback', provider: classifier.provider, model: classifier.model, reason: classifier.unavailableReason },
    };
  });

  /* ------------------------------------------------------------- auth */

  fastify.post('/api/auth/owner-login', async (req) => {
    if (!loginLimiter.check(ip(req), core.now())) throw new HttpError(429, 'rate_limited', 'Too many attempts; wait a minute');
    const body = OwnerLoginRequest.parse(req.body);
    return redeemOwnerLoginCode(db, body.code, config.tokenTtlMs, core.now());
  });

  /** Which sign-in buttons the app should show. */
  fastify.get('/api/auth/methods', async () => ({ google: google.configured, setupCode: true }));

  /** Setup code (CLI / startup log) → app-device token. For servers without Google sign-in. */
  fastify.post('/api/auth/setup-code', async (req) => {
    if (!loginLimiter.check(ip(req), core.now())) throw new HttpError(429, 'rate_limited', 'Too many attempts; wait a minute');
    const body = SetupCodeRequest.parse(req.body);
    return redeemSetupCode(db, body.code, body.label, config.tokenTtlMs, core.now());
  });

  /**
   * Sign in with Google, step 1 (in the app): creates a login request and the consent URL. The app opens the URL
   * in the system browser (Google blocks embedded WebViews) and polls with the secret only it knows.
   */
  fastify.post('/api/auth/google/start', async (req) => {
    if (!googleStartLimiter.check(ip(req), core.now())) throw new HttpError(429, 'rate_limited', 'Too many sign-in attempts; wait a minute');
    const body = GoogleLoginStartRequest.parse(req.body ?? {});
    if (!google.configured) throw new HttpError(503, 'google_not_configured', 'Sign in with Google is not set up on this server; use a setup code instead');
    const r = createLoginRequest(db, body.label, core.now());
    return { ...r, authUrl: google.loginUrl(r.requestId) };
  });

  /** Step 3 (in the app): collect the token once the consent finished in the browser. */
  fastify.post('/api/auth/google/poll', async (req) => {
    if (!googlePollLimiter.check(ip(req), core.now())) throw new HttpError(429, 'rate_limited', 'Polling too fast; wait a moment');
    const body = GoogleLoginPollRequest.parse(req.body);
    return pollLoginRequest(db, body.requestId, body.pollSecret, config.tokenTtlMs, core.now());
  });

  fastify.get('/api/me', { preHandler: anyToken }, async (req) => {
    const p = P(req);
    const label = p.clientId ? ((db.prepare('SELECT label FROM paired_clients WHERE id = ?').get(p.clientId) as { label: string } | undefined)?.label ?? null) : null;
    return { kind: p.kind, role: isApp(p) ? 'app' : 'extension', ownerId: p.ownerId, workshopId: p.workshopId, clientId: p.clientId, label, email: accountEmail(db, p.ownerId) };
  });

  fastify.post('/api/auth/logout', { preHandler: appOnly }, async (req) => {
    const p = P(req);
    if (p.kind === 'owner') revokeToken(db, p.tokenHash, core.now());
    else if (p.clientId) revokeClient(db, p.ownerId, p.clientId, core.now());
    live.revalidate();
    return { ok: true };
  });

  fastify.post('/api/pair', async (req) => {
    if (!pairLimiter.check(ip(req), core.now())) throw new HttpError(429, 'rate_limited', 'Too many pairing attempts; wait a minute');
    const body = PairRequest.parse(req.body);
    return redeemPairingCode(db, body, config.tokenTtlMs, core.now());
  });

  /* -------------------------------------------------------- workshops */

  fastify.get('/api/workshops', { preHandler: appOnly }, async (req) => core.listWorkshops(P(req)));
  fastify.post('/api/workshops', { preHandler: appOnly }, async (req, reply) => {
    return reply.status(201).send(core.createWorkshop(P(req), WorkshopInput.parse(req.body)));
  });
  fastify.get('/api/workshops/:wid', { preHandler: appOnly }, async (req) => core.summary(core.requireWorkshop(P(req), params(req).wid!, 'read')));
  fastify.patch('/api/workshops/:wid', { preHandler: appOnly }, async (req) => core.patchWorkshop(P(req), params(req).wid!, WorkshopPatch.parse(req.body)));
  fastify.delete('/api/workshops/:wid', { preHandler: appOnly }, async (req) => {
    const wid = params(req).wid!;
    core.deleteWorkshop(P(req), wid);
    calendar.forgetWorkshop(P(req).ownerId, wid);
    live.revalidate();
    return { ok: true };
  });
  fastify.post('/api/workshops/:wid/sessions', { preHandler: appOnly }, async (req, reply) => {
    return reply.status(201).send(core.newSession(P(req), params(req).wid!));
  });
  fastify.post('/api/workshops/:wid/pairing-codes', { preHandler: appOnly }, async (req, reply) => {
    const w = core.requireWorkshop(P(req), params(req).wid!, 'manage');
    const body = CreatePairingCodeRequest.parse(req.body);
    return reply.status(201).send(createPairingCode(db, w.ownerId, body.kind, core.now()));
  });
  fastify.get('/api/workshops/:wid/clients', { preHandler: appOnly }, async (req) => {
    const w = core.requireWorkshop(P(req), params(req).wid!, 'manage');
    return repo.listClients(db, w.ownerId).map(({ status: _s, ...c }) => c);
  });
  // Devices belong to the account and follow its active workshop. kind 'plugin' = one-time sign-in code for another
  // phone/browser (a full-rights app device of this account); kind 'extension' = the browser extension.
  fastify.post('/api/pairing-codes', { preHandler: appOnly }, async (req, reply) => {
    const body = CreatePairingCodeRequest.parse(req.body);
    return reply.status(201).send(createPairingCode(db, P(req).ownerId, body.kind, core.now()));
  });
  fastify.get('/api/clients', { preHandler: appOnly }, async (req) => repo.listClients(db, P(req).ownerId).map(({ status: _s, ...c }) => c));
  fastify.get('/api/active-workshop', { preHandler: anyToken }, async (req) => {
    const wid = P(req).workshopId;
    const w = wid ? repo.getWorkshop(db, wid) : null;
    return { workshopId: w?.id ?? null, workshopTitle: w?.title ?? null };
  });
  fastify.post('/api/active-workshop', { preHandler: appOnly }, async (req) => {
    const body = z.object({ workshopId: z.string().max(64) }).parse(req.body);
    core.selectWorkshop(P(req), body.workshopId);
    const wid = activeWorkshopId(db, P(req).ownerId);
    return { workshopId: wid, workshopTitle: wid ? repo.getWorkshop(db, wid)?.title ?? null : null };
  });
  fastify.post('/api/clients/:cid/revoke', { preHandler: appOnly }, async (req) => {
    revokeClient(db, P(req).ownerId, params(req).cid!, core.now());
    live.revalidate();
    return { ok: true };
  });

  /* --------------------------------------------------------- sessions */

  fastify.get('/api/sessions/:sid/snapshot', { preHandler: appOnly }, async (req) => {
    const sid = params(req).sid!;
    core.requireSession(P(req), sid, 'read');
    return core.snapshot(sid);
  });
  fastify.post('/api/sessions/:sid/actions', { preHandler: appOnly }, async (req) => {
    const sid = params(req).sid!;
    const action = SessionAction.parse(req.body);
    const r = core.applyAction(P(req), sid, action);
    return { ok: true, duplicate: r.duplicate, snapshot: core.snapshot(sid) };
  });
  fastify.get('/api/sessions/:sid/messages', { preHandler: appOnly }, async (req) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(500).default(200) }).parse(req.query);
    return core.messages(P(req), params(req).sid!, q.limit);
  });
  fastify.delete('/api/sessions/:sid/messages', { preHandler: appOnly }, async (req) => core.deleteMessages(P(req), params(req).sid!));
  fastify.get('/api/sessions/:sid/export', { preHandler: appOnly }, async (req) => core.exportQuestions(P(req), params(req).sid!));
  fastify.get('/api/sessions/:sid/metrics', { preHandler: appOnly }, async (req) => core.metrics(P(req), params(req).sid!));

  /* -------------------------------------------------------- ingestion */

  fastify.post('/api/ingest/batch', { preHandler: extensionOnly }, async (req) => {
    const p = P(req);
    if (!ingestLimiter.check(p.clientId ?? ip(req), core.now())) throw new HttpError(429, 'rate_limited', 'Too many batches');
    const body = IngestBatchRequest.parse(req.body);
    return core.ingest(p, body);
  });
  fastify.post('/api/ingest/heartbeat', { preHandler: extensionOnly }, async (req) => {
    const body = HeartbeatRequest.parse(req.body);
    return { ok: true, ...core.heartbeat(P(req), body) };
  });
  // Approved answers for the extension to post into the meeting chat (long-poll up to 25 s).
  fastify.get('/api/ingest/outbox', { preHandler: extensionOnly }, async (req) => {
    const p = P(req);
    const q = z.object({ waitMs: z.coerce.number().int().min(0).max(25_000).default(0) }).parse(req.query);
    const until = Date.now() + q.waitMs;
    for (;;) {
      // Re-resolved on every round: revocation and a change of the account's active workshop take effect at once.
      const cur = resolveToken(db, bearerFrom(req.headers.authorization), core.now());
      if (!cur || cur.kind !== 'extension' || cur.ownerId !== p.ownerId) throw new HttpError(401, 'unauthorized', 'Token revoked');
      if (!cur.workshopId) return { items: [] };
      const { items, touched } = leaseOutbox(db, cur.workshopId, core.now());
      for (const sid of touched) core.changed(sid);
      if (items.length > 0 || Date.now() >= until || closing) return { items };
      await new Promise((r) => setTimeout(r, 400));
    }
  });
  fastify.post('/api/ingest/outbox/:id/result', { preHandler: extensionOnly }, async (req) => {
    const body = OutboxResultRequest.parse(req.body);
    const sid = outboxResult(db, P(req).ownerId, params(req).id!, body.ok, body.error, body.detail, core.now());
    if (sid) core.changed(sid);
    return { ok: true };
  });

  /* ------------------------------------------------ google + calendar */

  fastify.get('/api/google/status', { preHandler: appOnly }, async (req) => google.status(P(req).ownerId));
  fastify.post('/api/google/connect', { preHandler: appOnly }, async (req) => ({ authUrl: google.connectUrl(P(req).ownerId) }));
  fastify.post('/api/google/disconnect', { preHandler: appOnly }, async (req) => {
    await google.disconnect(P(req).ownerId);
    return { ok: true };
  });
  // Browser redirect target after Google consent. No bearer token: the single-use state decides both the flow
  // (connect a calendar to a signed-in account, or sign in) and whom it is for; the caller cannot choose either.
  fastify.get('/api/google/callback', async (req, reply) => {
    const q = z.object({ state: z.string().max(200).optional(), code: z.string().max(2000).optional(), error: z.string().max(200).optional() }).parse(req.query);
    const page = (ok: boolean, title: string, message: string) =>
      reply
        .type('text/html; charset=utf-8')
        .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'")
        .header('cache-control', 'no-store')
        .header('referrer-policy', 'no-referrer')
        .send(callbackPage(ok, title, message));
    const now = core.now();
    const st = q.state ? google.takeState(q.state) : null;
    if (!st) {
      return page(false, 'Not connected', q.error === 'access_denied' ? 'You declined access. Nothing was connected.' : 'This sign-in link expired or was already used. Start again in the Stagehand app.');
    }
    const firstScan = (ownerId: string) => {
      calendar.scan(ownerId).catch((e: unknown) => log('first calendar scan failed', { error: String(e).slice(0, 200) }));
    };

    if (st.flow === 'connect') {
      if (q.error || !q.code) return page(false, 'Not connected', q.error === 'access_denied' ? 'You declined access. Nothing was connected.' : 'Google did not complete the sign-in.');
      try {
        google.storeGrant(st.ownerId, await google.exchange(st, q.code));
      } catch (e) {
        return page(false, 'Not connected', e instanceof GoogleError ? e.message : 'Connecting Google failed. Try again from the Stagehand app.');
      }
      firstScan(st.ownerId);
      return page(true, 'Connected', 'Google Calendar is connected. You can close this tab and return to Stagehand.');
    }

    // Sign in with Google: the identity that consented decides the account.
    const fail = (message: string) => {
      denyLoginRequest(db, st.loginRequestId, message, now);
      return page(false, 'Not signed in', message);
    };
    if (q.error || !q.code) return fail(q.error === 'access_denied' ? 'You declined access, so you were not signed in.' : 'Google did not complete the sign-in.');
    let grant;
    try {
      grant = await google.exchange(st, q.code);
    } catch (e) {
      return fail(e instanceof GoogleError ? e.message : 'Google sign-in failed. Try again from the Stagehand app.');
    }
    if (!grant.sub) return fail('Google did not say who signed in. Try again from the Stagehand app.');
    const account = resolveGoogleAccount(db, { sub: grant.sub, email: grant.email, emailVerified: grant.emailVerified }, config.allowedEmails, now);
    if (!account.ok) return fail(account.message);
    // The same consent connects Calendar/Drive — unless the account deliberately uses another Google account's calendar.
    let calendarConnected = false;
    let note = '';
    const cur = google.status(account.ownerId);
    if (!cur.connected || !cur.email || !grant.email || cur.email.toLowerCase() === grant.email.toLowerCase()) {
      try {
        google.storeGrant(account.ownerId, grant);
        calendarConnected = true;
      } catch (e) {
        note = ` Your calendar is not connected yet (${e instanceof GoogleError ? e.message : 'Google did not grant access'}).`;
      }
    }
    if (!approveLoginRequest(db, st.loginRequestId, account.ownerId, grant.email, now)) {
      return page(false, 'Not signed in', 'This sign-in expired. Start again in the Stagehand app.');
    }
    log('google sign-in approved', { account: account.how, calendarConnected });
    if (calendarConnected) firstScan(account.ownerId);
    return page(true, 'Signed in', `Signed in. Return to Stagehand.${note}`);
  });
  fastify.get('/api/calendar/candidates', { preHandler: appOnly }, async (req) => calendar.list(P(req).ownerId));
  fastify.post('/api/calendar/scan', { preHandler: appOnly }, async (req) => calendar.scan(P(req).ownerId));
  fastify.post('/api/calendar/candidates/:eventId/import', { preHandler: appOnly }, async (req, reply) => {
    const body = ImportCandidateRequest.parse(req.body ?? {});
    return reply.status(201).send(await calendar.import(P(req), params(req).eventId!, body.proposal));
  });
  fastify.post('/api/calendar/candidates/:eventId/ignore', { preHandler: appOnly }, async (req) => {
    calendar.ignore(P(req).ownerId, params(req).eventId!);
    return { ok: true };
  });

  /* ------------------------------------------------ workshop materials */

  fastify.get('/api/workshops/:wid/context', { preHandler: appOnly }, async (req) => {
    const w = core.requireWorkshop(P(req), params(req).wid!, 'read');
    return context.get(w.id);
  });
  fastify.post('/api/workshops/:wid/context/sources', { preHandler: appOnly }, async (req) => {
    const w = core.requireWorkshop(P(req), params(req).wid!, 'manage');
    return context.addSource(w.ownerId, w.id, AddContextSourceRequest.parse(req.body));
  });
  fastify.delete('/api/workshops/:wid/context/sources/:sourceId', { preHandler: appOnly }, async (req) => {
    const w = core.requireWorkshop(P(req), params(req).wid!, 'manage');
    return context.removeSource(w.id, params(req).sourceId!);
  });
  /** Write the agenda from the workshop's materials (replaces the current one). */
  fastify.post('/api/workshops/:wid/agenda/generate', { preHandler: appOnly }, async (req) => {
    const p = P(req);
    const wid = params(req).wid!;
    const w = core.requireWorkshop(p, wid, 'control');
    if (!llm.available) throw new HttpError(409, 'ai_unavailable', llm.unavailableReason ?? 'AI is not available on this server');
    if (!budget.left(w.ownerId)) throw new HttpError(409, 'ai_budget', "Today's AI budget for this account is used up");
    const docs = context.docs(wid);
    if (docs.length === 0) throw new HttpError(409, 'no_materials', 'Add slides, a doc or a link first: the agenda is written from your materials');
    let sections;
    try {
      const r = await proposeAgenda(llm, { title: w.title, durationMin: Math.round(w.totalDurationSec / 60) }, docs);
      budget.add(w.ownerId, r.tokens);
      sections = r.sections;
    } catch (e) {
      budget.addFromError(w.ownerId, e);
      throw new HttpError(502, 'agenda_failed', 'Claude could not write the agenda; try again');
    }
    if (sections.length === 0) throw new HttpError(502, 'agenda_failed', 'Claude returned no agenda items; try again');
    return core.patchWorkshop(p, wid, { sections });
  });

  fastify.post('/api/workshops/:wid/context/rebuild', { preHandler: appOnly }, async (req) => {
    const w = core.requireWorkshop(P(req), params(req).wid!, 'manage');
    return context.rebuild(w.ownerId, w.id);
  });

  /* ----------------------------------------------------------- live */

  fastify.register(async (scope) => {
    scope.get('/ws', { websocket: true }, (socket) => live.attach(socket));
  });

  /* ------------------------------------------------- dashboard (hub) */

  const hubDist = config.hubDist ? resolve(config.hubDist) : resolve(process.cwd(), '../hub/dist');
  if (existsSync(resolve(hubDist, 'index.html'))) {
    await fastify.register(fastifyStatic, { root: hubDist, prefix: '/', index: ['index.html'] });
    fastify.setNotFoundHandler((req: FastifyRequest, reply: FastifyReply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/ws')) return reply.sendFile('index.html');
      return reply.status(404).send({ error: 'not_found', message: 'Not found' });
    });
  } else {
    fastify.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: 'not_found', message: 'Not found' }));
  }

  let ticker: ReturnType<typeof setInterval> | null = null;
  if (opts.ticker !== false) {
    ticker = setInterval(() => {
      try {
        core.tick();
      } catch (e) {
        fastify.log.error({ err: (e as Error).message }, 'tick failed');
      }
    }, 1000);
    ticker.unref?.();
  }
  calendar.startAutoScan(opts.ticker === false ? 0 : config.calendar.scanMinutes);
  const recovered = core.recoverAfterRestart();
  if (recovered) fastify.log.info({ recovered }, 'reprocessed unclassified messages after restart');

  return {
    fastify,
    core,
    live,
    google,
    context,
    calendar,
    answers,
    logSetupCodeIfNeeded() {
      const now = core.now();
      if (google.configured || hasAppSignIn(db, now)) return null;
      const c = createOwnerLoginCode(db, ensureOwner(db, now), now);
      // The code is single use and short-lived; tokens are never logged.
      fastify.log.info(
        { expiresAt: new Date(c.expiresAt).toISOString() },
        `Nobody is signed in yet. Setup code (single use, 15 min): ${c.code} — open ${config.publicUrl} and choose "Use a setup code". For a fresh code run: npm run bootstrap`,
      );
      return c;
    },
    async close() {
      closing = true;
      if (ticker) clearInterval(ticker);
      calendar.stop();
      live.close();
      await fastify.close();
      if (!opts.db) db.close();
    },
  };
}

function callbackPage(ok: boolean, title: string, message: string): string {
  const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stagehand · Google</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#0b0f14;color:#e8edf3;display:grid;place-items:center;min-height:100vh;margin:0}main{max-width:28rem;padding:2rem}h1{font-size:1.25rem;color:${ok ? '#7ee2a8' : '#ffb4a8'}}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(message)}</p></main></body></html>`;
}
