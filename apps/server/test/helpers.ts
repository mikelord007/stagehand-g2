import { buildApp, type App } from '../src/app.js';
import { testConfig, type Config } from '../src/config.js';
import { openDb, type DB } from '../src/db.js';
import { createOwnerLoginCode, ensureOwner } from '../src/auth.js';
import type { Classifier } from '../src/intelligence/ai.js';
import type { AppOptions } from '../src/app.js';
import { randomId, type IngestMessage, type Snapshot, type WorkshopSummary } from '@stagehand/shared';

export class FakeClock {
  t = 1_800_000_000_000;
  now = () => this.t;
  advance(ms: number) {
    this.t += ms;
  }
}

export interface Ctx {
  app: App;
  clock: FakeClock;
  db: DB;
  owner: string;
  workshop: WorkshopSummary;
  sessionId: string;
  extToken: string;
  pluginToken: string;
  ingest(lines: { author: string; text: string; key?: string; authorId?: string | null }[]): Promise<{ accepted: number; duplicates: number }>;
  snapshot(): Promise<Snapshot>;
  action(body: Record<string, unknown>, token?: string): Promise<{ status: number; json: any }>; // eslint-disable-line @typescript-eslint/no-explicit-any
  close(): Promise<void>;
}

export async function setup(
  opts: { classifier?: Classifier; config?: Partial<Config>; db?: DB; settings?: Record<string, unknown> } & Pick<AppOptions, 'llm' | 'googleFetch' | 'web'> = {},
): Promise<Ctx> {
  const clock = new FakeClock();
  const db = opts.db ?? openDb(':memory:');
  const config = testConfig(opts.config);
  const app = await buildApp({ config, db, classifier: opts.classifier, now: clock.now, ticker: false, llm: opts.llm, googleFetch: opts.googleFetch, web: opts.web });
  const ownerId = ensureOwner(db, clock.t);
  const { code } = createOwnerLoginCode(db, ownerId, clock.t);
  const login = await app.fastify.inject({ method: 'POST', url: '/api/auth/owner-login', payload: { code } });
  const owner = login.json().token as string;
  const wres = await app.fastify.inject({
    method: 'POST',
    url: '/api/workshops',
    headers: { authorization: `Bearer ${owner}` },
    payload: {
      title: 'Intro to Deploys',
      totalDurationSec: 3600,
      sections: [
        { id: 's1', title: 'Welcome', plannedSec: 600, cue: 'Share repo link' },
        { id: 's2', title: 'Deploy', plannedSec: 1800, cue: '' },
        { id: 's3', title: 'Q&A', plannedSec: 1200, cue: '' },
      ],
      settings: opts.settings,
    },
  });
  const workshop = wres.json() as WorkshopSummary;
  const pair = async (kind: 'extension' | 'plugin') => {
    const c = await app.fastify.inject({
      method: 'POST',
      url: `/api/workshops/${workshop.workshop.id}/pairing-codes`,
      headers: { authorization: `Bearer ${owner}` },
      payload: { kind },
    });
    const r = await app.fastify.inject({ method: 'POST', url: '/api/pair', payload: { code: c.json().code, kind, label: `test ${kind}` } });
    return r.json().token as string;
  };
  const extToken = await pair('extension');
  const pluginToken = await pair('plugin');
  const sessionId = workshop.currentSession!.id;
  const captureId = 'cap-' + randomId().slice(0, 10);
  let counter = 0;
  const ctx: Ctx = {
    app,
    clock,
    db,
    owner,
    workshop,
    sessionId,
    extToken,
    pluginToken,
    async ingest(lines) {
      const messages: IngestMessage[] = lines.map((l) => ({
        sourceKey: l.key ?? `k${counter++}`,
        nativeId: null,
        platform: 'meet',
        originalTimestamp: null,
        observedAt: clock.t,
        authorName: l.author,
        authorId: l.authorId ?? null,
        identityQuality: l.authorId ? 'platform_id' : 'display_name',
        text: l.text,
        scope: 'everyone',
      }));
      const r = await app.fastify.inject({
        method: 'POST',
        url: '/api/ingest/batch',
        headers: { authorization: `Bearer ${extToken}` },
        payload: { captureId, sentAt: clock.t, messages },
      });
      if (r.statusCode !== 200) throw new Error(`ingest failed ${r.statusCode} ${r.body}`);
      await app.core.engine.drain();
      return r.json();
    },
    async snapshot() {
      const r = await app.fastify.inject({ method: 'GET', url: `/api/sessions/${sessionId}/snapshot`, headers: { authorization: `Bearer ${owner}` } });
      return r.json() as Snapshot;
    },
    async action(body, token = owner) {
      const r = await app.fastify.inject({
        method: 'POST',
        url: `/api/sessions/${sessionId}/actions`,
        headers: { authorization: `Bearer ${token}` },
        payload: { clientActionId: randomId('act'), ...body },
      });
      return { status: r.statusCode, json: r.json() };
    },
    async close() {
      await app.close();
      if (!opts.db) db.close();
    },
  };
  return ctx;
}

export const openAlerts = (s: Snapshot) => s.alerts.filter((a) => a.status === 'open');
