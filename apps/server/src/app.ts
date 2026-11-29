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
  ImportCandidateRequest,
  OutboxResultRequest,
  HeartbeatRequest,
  IngestBatchRequest,
  LIMITS,
  OwnerLoginRequest,
  PairRequest,
  SessionAction,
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
  bearerFrom,
  activeWorkshopId,
  createPairingCode,
  redeemOwnerLoginCode,
  redeemPairingCode,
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
              req: (req: FastifyRequest) => ({ method: req.method, url: req.url.replace(/([?&](token|code)=)[^&]+/g, '$1[redacted]') }),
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
  const context = new ContextService({ db, llm, now: core.now, google, web, fetchWebLinks: config.calendar.fetchWebLinks, notifyWorkshop, log });
  const answers = new AnswerService({ db, llm, context, now: core.now, changed: (sid) => core.changed(sid), sessionTokenBudget: config.ai.sessionTokenBudget, log });
  const calendar = new CalendarService({ db, core, google, context, llm, web, now: core.now, days: config.calendar.days, fetchWebLinks: config.calendar.fetchWebLinks, log });
  core.answersUnavailable = (wid) => answers.unavailable(wid);
  core.onChange((sid) => answers.maybeDraft(sid));
  core.onAction((_sid, a) => {
    if (a.type === 'request_answer') void answers.draft(a.alertId);
  });

  const pairLimiter = new RateLimiter(10, 60_000);
  const loginLimiter = new RateLimiter(10, 60_000);
  const ingestLimiter = new RateLimiter(240, 60_000);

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
  const ownerOnly = auth(['owner']);
  const ownerOrPlugin = auth(['owner', 'plugin']);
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

  fastify.get('/api/me', { preHandler: anyToken }, async (req) => {
    const p = P(req);
    return { kind: p.kind, ownerId: p.ownerId, workshopId: p.workshopId, clientId: p.clientId };
  });

  fastify.post('/api/auth/logout', { preHandler: ownerOrPlugin }, async (req) => {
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

  fastify.get('/api/workshops', { preHandler: ownerOrPlugin }, async (req) => core.listWorkshops(P(req)));
  fastify.post('/api/workshops', { preHandler: ownerOnly }, async (req, reply) => {
    return reply.status(201).send(core.createWorkshop(P(req), WorkshopInput.parse(req.body)));
  });
  fastify.get('/api/workshops/:wid', { preHandler: ownerOrPlugin }, async (req) => core.summary(core.requireWorkshop(P(req), params(req).wid!, 'read')));
  fastify.patch('/api/workshops/:wid', { preHandler: ownerOrPlugin }, async (req) => core.patchWorkshop(P(req), params(req).wid!, WorkshopPatch.parse(req.body)));
  fastify.delete('/api/workshops/:wid', { preHandler: ownerOnly }, async (req) => {
    const wid = params(req).wid!;
    core.deleteWorkshop(P(req), wid);
    calendar.forgetWorkshop(P(req).ownerId, wid);
    live.revalidate();
    return { ok: true };
  });
  fastify.post('/api/workshops/:wid/sessions', { preHandler: ownerOrPlugin }, async (req, reply) => {
    return reply.status(201).send(core.newSession(P(req), params(req).wid!));
  });
  fastify.post('/api/workshops/:wid/pairing-codes', { preHandler: ownerOnly }, async (req, reply) => {
    const w = core.requireWorkshop(P(req), params(req).wid!, 'manage');
    const body = CreatePairingCodeRequest.parse(req.body);
    return reply.status(201).send(createPairingCode(db, w.ownerId, body.kind, core.now()));
  });
  fastify.get('/api/workshops/:wid/clients', { preHandler: ownerOnly }, async (req) => {
    const w = core.requireWorkshop(P(req), params(req).wid!, 'manage');
    return repo.listClients(db, w.ownerId).map(({ status: _s, ...c }) => c);
  });
  // Devices are paired once to the owner's account and follow the active workshop.
  fastify.post('/api/pairing-codes', { preHandler: ownerOnly }, async (req, reply) => {
    const body = CreatePairingCodeRequest.parse(req.body);
    return reply.status(201).send(createPairingCode(db, P(req).ownerId, body.kind, core.now()));
  });
  fastify.get('/api/clients', { preHandler: ownerOnly }, async (req) => repo.listClients(db, P(req).ownerId).map(({ status: _s, ...c }) => c));
  fastify.get('/api/active-workshop', { preHandler: anyToken }, async (req) => {
    const p = P(req);
    const wid = p.kind === 'owner' ? activeWorkshopId(db, p.ownerId) : p.workshopId;
    const w = wid ? repo.getWorkshop(db, wid) : null;
    return { workshopId: w?.id ?? null, workshopTitle: w?.title ?? null };
  });
  fastify.post('/api/active-workshop', { preHandler: ownerOnly }, async (req) => {
    const body = z.object({ workshopId: z.string().max(64) }).parse(req.body);
    core.selectWorkshop(P(req), body.workshopId);
    const wid = activeWorkshopId(db, P(req).ownerId);
    return { workshopId: wid, workshopTitle: wid ? repo.getWorkshop(db, wid)?.title ?? null : null };
  });
  fastify.post('/api/clients/:cid/revoke', { preHandler: ownerOnly }, async (req) => {
    revokeClient(db, P(req).ownerId, params(req).cid!, core.now());
    live.revalidate();
    return { ok: true };
  });

  /* --------------------------------------------------------- sessions */

  fastify.get('/api/sessions/:sid/snapshot', { preHandler: ownerOrPlugin }, async (req) => {
    const sid = params(req).sid!;
    core.requireSession(P(req), sid, 'read');
    return core.snapshot(sid);
  });
  fastify.post('/api/sessions/:sid/actions', { preHandler: ownerOrPlugin }, async (req) => {
    const sid = params(req).sid!;
    const action = SessionAction.parse(req.body);
    const r = core.applyAction(P(req), sid, action);
    return { ok: true, duplicate: r.duplicate, snapshot: core.snapshot(sid) };
  });
  fastify.get('/api/sessions/:sid/messages', { preHandler: ownerOrPlugin }, async (req) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(500).default(200) }).parse(req.query);
    return core.messages(P(req), params(req).sid!, q.limit);
  });
  fastify.delete('/api/sessions/:sid/messages', { preHandler: ownerOnly }, async (req) => core.deleteMessages(P(req), params(req).sid!));
  fastify.get('/api/sessions/:sid/export', { preHandler: ownerOrPlugin }, async (req) => core.exportQuestions(P(req), params(req).sid!));
  fastify.get('/api/sessions/:sid/metrics', { preHandler: ownerOrPlugin }, async (req) => core.metrics(P(req), params(req).sid!));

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
      if (!resolveToken(db, bearerFrom(req.headers.authorization), core.now())) throw new HttpError(401, 'unauthorized', 'Token revoked');
      if (!p.workshopId) return { items: [] };
      const { items, touched } = leaseOutbox(db, p.workshopId, core.now());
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

  fastify.get('/api/google/status', { preHandler: ownerOnly }, async (req) => google.status(P(req).ownerId));
  fastify.post('/api/google/connect', { preHandler: ownerOnly }, async (req) => ({ authUrl: google.connectUrl(P(req).ownerId) }));
  fastify.post('/api/google/disconnect', { preHandler: ownerOnly }, async (req) => {
    await google.disconnect(P(req).ownerId);
    return { ok: true };
  });
  // Browser redirect target after Google consent (no bearer token: bound by the single-use state).
  fastify.get('/api/google/callback', async (req, reply) => {
    const q = z.object({ state: z.string().max(200).optional(), code: z.string().max(2000).optional(), error: z.string().max(200).optional() }).parse(req.query);
    let ok = false;
    let message: string;
    if (q.error || !q.state || !q.code) {
      message = q.error === 'access_denied' ? 'You declined access. Nothing was connected.' : 'Google did not complete the sign-in.';
    } else {
      try {
        const ownerId = await google.handleCallback(q.state, q.code);
        ok = true;
        message = 'Google Calendar is connected. You can close this tab and return to Stagehand.';
        calendar.scan(ownerId).catch((e: unknown) => log('first calendar scan failed', { error: String(e).slice(0, 200) }));
      } catch (e) {
        message = e instanceof GoogleError ? e.message : 'Connecting Google failed. Try again from the dashboard.';
      }
    }
    return reply
      .type('text/html; charset=utf-8')
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'")
      .send(callbackPage(ok, message));
  });
  fastify.get('/api/calendar/candidates', { preHandler: ownerOnly }, async (req) => calendar.list(P(req).ownerId));
  fastify.post('/api/calendar/scan', { preHandler: ownerOnly }, async (req) => calendar.scan(P(req).ownerId));
  fastify.post('/api/calendar/candidates/:eventId/import', { preHandler: ownerOnly }, async (req, reply) => {
    const body = ImportCandidateRequest.parse(req.body ?? {});
    return reply.status(201).send(await calendar.import(P(req), params(req).eventId!, body.proposal));
  });
  fastify.post('/api/calendar/candidates/:eventId/ignore', { preHandler: ownerOnly }, async (req) => {
    calendar.ignore(P(req).ownerId, params(req).eventId!);
    return { ok: true };
  });

  /* ------------------------------------------------ workshop materials */

  fastify.get('/api/workshops/:wid/context', { preHandler: ownerOrPlugin }, async (req) => {
    const w = core.requireWorkshop(P(req), params(req).wid!, 'read');
    return context.get(w.id);
  });
  fastify.post('/api/workshops/:wid/context/sources', { preHandler: ownerOnly }, async (req) => {
    const w = core.requireWorkshop(P(req), params(req).wid!, 'manage');
    return context.addSource(w.ownerId, w.id, AddContextSourceRequest.parse(req.body));
  });
  fastify.delete('/api/workshops/:wid/context/sources/:sourceId', { preHandler: ownerOnly }, async (req) => {
    const w = core.requireWorkshop(P(req), params(req).wid!, 'manage');
    return context.removeSource(w.id, params(req).sourceId!);
  });
  fastify.post('/api/workshops/:wid/context/rebuild', { preHandler: ownerOnly }, async (req) => {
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

function callbackPage(ok: boolean, message: string): string {
  const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stagehand · Google</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#0b0f14;color:#e8edf3;display:grid;place-items:center;min-height:100vh;margin:0}main{max-width:28rem;padding:2rem}h1{font-size:1.25rem;color:${ok ? '#7ee2a8' : '#ffb4a8'}}</style></head>
<body><main><h1>${ok ? 'Connected' : 'Not connected'}</h1><p>${esc(message)}</p></main></body></html>`;
}
