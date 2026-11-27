import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z, ZodError } from 'zod';
import {
  CreatePairingCodeRequest,
  HeartbeatRequest,
  IngestBatchRequest,
  LIMITS,
  OwnerLoginRequest,
  PairRequest,
  ReplayRequest,
  SessionAction,
  WorkshopInput,
  WorkshopPatch,
} from '@stagehand/shared';
import type { Config } from './config.js';
import { openDb, type DB } from './db.js';
import { Core } from './core.js';
import { LiveHub } from './live.js';
import { Replayer } from './replay.js';
import {
  HttpError,
  RateLimiter,
  bearerFrom,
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

export const VERSION = '0.1.0';

export interface AppOptions {
  config: Config;
  db?: DB;
  classifier?: Classifier;
  now?: () => number;
  /** Disable the 1 s background ticker (tests drive ticks manually). */
  ticker?: boolean;
}

export interface App {
  fastify: FastifyInstance;
  core: Core;
  live: LiveHub;
  replayer: Replayer;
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
  const replayer = new Replayer(core, live);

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
    const body = WorkshopInput.extend({ isDemo: z.boolean().optional() }).parse(req.body);
    const { isDemo, ...input } = body;
    return reply.status(201).send(core.createWorkshop(P(req), input, { isDemo }));
  });
  fastify.get('/api/workshops/:wid', { preHandler: ownerOrPlugin }, async (req) => core.summary(core.requireWorkshop(P(req), params(req).wid!, 'read')));
  fastify.patch('/api/workshops/:wid', { preHandler: ownerOrPlugin }, async (req) => core.patchWorkshop(P(req), params(req).wid!, WorkshopPatch.parse(req.body)));
  fastify.delete('/api/workshops/:wid', { preHandler: ownerOnly }, async (req) => {
    const wid = params(req).wid!;
    const sessions = db.prepare('SELECT id FROM sessions WHERE workshop_id = ?').all(wid) as { id: string }[];
    for (const s of sessions) replayer.cancel(s.id);
    core.deleteWorkshop(P(req), wid);
    live.revalidate();
    return { ok: true };
  });
  fastify.post('/api/workshops/:wid/sessions', { preHandler: ownerOrPlugin }, async (req, reply) => {
    const body = z.object({ isDemo: z.boolean().optional() }).parse(req.body ?? {});
    return reply.status(201).send(core.newSession(P(req), params(req).wid!, body.isDemo ?? false));
  });
  fastify.post('/api/workshops/:wid/pairing-codes', { preHandler: ownerOnly }, async (req, reply) => {
    const w = core.requireWorkshop(P(req), params(req).wid!, 'manage');
    const body = CreatePairingCodeRequest.parse(req.body);
    return reply.status(201).send(createPairingCode(db, w.ownerId, w.id, body.kind, core.now()));
  });
  fastify.get('/api/workshops/:wid/clients', { preHandler: ownerOnly }, async (req) => {
    const w = core.requireWorkshop(P(req), params(req).wid!, 'manage');
    return repo.listClients(db, w.id).map(({ status: _s, ...c }) => c);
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
  fastify.delete('/api/sessions/:sid/messages', { preHandler: ownerOnly }, async (req) => {
    replayer.cancel(params(req).sid!);
    return core.deleteMessages(P(req), params(req).sid!);
  });
  fastify.get('/api/sessions/:sid/export', { preHandler: ownerOrPlugin }, async (req) => core.exportQuestions(P(req), params(req).sid!));
  fastify.get('/api/sessions/:sid/metrics', { preHandler: ownerOrPlugin }, async (req) => core.metrics(P(req), params(req).sid!));
  fastify.post('/api/sessions/:sid/replay', { preHandler: ownerOrPlugin }, async (req) => {
    const body = ReplayRequest.parse(req.body);
    const r = replayer.start(P(req), params(req).sid!, body.scenario, body.speed);
    return { ok: true, scenario: body.scenario, messageCount: r.messageCount };
  });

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
  const recovered = core.recoverAfterRestart();
  if (recovered) fastify.log.info({ recovered }, 'reprocessed unclassified messages after restart');

  return {
    fastify,
    core,
    live,
    replayer,
    async close() {
      if (ticker) clearInterval(ticker);
      replayer.cancelAll();
      live.close();
      await fastify.close();
      if (!opts.db) db.close();
    },
  };
}
