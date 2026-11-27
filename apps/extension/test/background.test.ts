// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { Background, HEARTBEAT_MIN_MS, type TabInfo, type TabsPort } from '../src/background/controller.js';
import { backoffDelay } from '../src/background/backoff.js';
import { enqueue, QUEUE_MAX, selectBatch } from '../src/background/queue.js';
import { load, type QueueEntry } from '../src/background/state.js';
import { MemoryKV } from '../src/background/storage.js';
import { normalizeServerUrl, validateRuntimeMessage } from '../src/background/validate.js';
import type { CapturedMessage, ContentConfig } from '../src/messages.js';

/* ------------------------------------------------------------------ helpers */

const EXT = 'abcdefghijklmnopabcdefghijklmnop';
const POPUP = { id: EXT, url: `chrome-extension://${EXT}/popup.html` };
const tabSender = (tabId: number, frameId = 0) => ({ id: EXT, url: 'https://meet.google.com/abc-defg-hij', tab: { id: tabId }, frameId });

function msg(key: string, text = `text ${key}`): CapturedMessage {
  return {
    sourceKey: key,
    nativeId: null,
    platform: 'meet',
    originalTimestamp: '10:00 AM',
    observedAt: 1_700_000_000_000,
    authorName: 'Alice',
    authorId: null,
    identityQuality: 'display_name',
    text,
    scope: 'everyone',
  };
}

type Handler = (path: string, body: unknown, auth: string | null) => { status: number; body: unknown } | 'network';

function fakeServer(custom?: Handler) {
  const calls: { path: string; body: { messages: CapturedMessage[] } & Record<string, unknown>; auth: string | null }[] = [];
  const delivered: string[] = [];
  const fallback: Handler = (path, body) => {
    if (path === '/api/pair')
      return { status: 200, body: { token: 'tok_secret_1', clientId: 'cl_1', kind: 'extension', workshopId: 'w1', workshopTitle: 'Intro to Docker', expiresAt: 0 } };
    if (path === '/api/ingest/batch') {
      const msgs = (body as { messages: CapturedMessage[] }).messages;
      return { status: 200, body: { accepted: msgs.length, duplicates: 0, rejected: [], sessionId: 's1' } };
    }
    if (path === '/api/ingest/heartbeat') return { status: 200, body: { ok: true, sessionId: 's1' } };
    if (path === '/api/health') return { status: 200, body: { ok: true } };
    return { status: 404, body: { error: 'not_found', message: 'nope' } };
  };
  let handler: Handler = custom ?? fallback;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? null;
    calls.push({ path, body, auth });
    const r = handler(path, body, auth) ?? fallback(path, body, auth);
    if (r === 'network') throw new TypeError('Failed to fetch');
    if (path === '/api/ingest/batch' && r.status === 200) delivered.push(...(body.messages as CapturedMessage[]).map((m) => m.sourceKey));
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  });
  return {
    fetch,
    calls,
    delivered,
    batches: () => calls.filter((c) => c.path === '/api/ingest/batch'),
    setHandler(h: Handler | null) {
      handler = h ? (p, b, a) => h(p, b, a) ?? fallback(p, b, a) : fallback;
    },
  };
}

function fakeTabs(initial: TabInfo[] = [{ id: 7, url: 'https://meet.google.com/abc-defg-hij' }]) {
  const tabs = new Map(initial.map((t) => [t.id, t]));
  const injected: { tabId: number; config: ContentConfig }[] = [];
  const stops: { tabId: number; captureId: string }[] = [];
  const port: TabsPort = {
    get: async (id) => tabs.get(id) ?? null,
    inject: async (tabId, config) => {
      if (!tabs.has(tabId)) throw new Error('No tab');
      injected.push({ tabId, config });
    },
    sendStop: async (tabId, captureId) => {
      stops.push({ tabId, captureId });
    },
  };
  return { port, tabs, injected, stops };
}

async function setup(opts: { server?: ReturnType<typeof fakeServer>; tabs?: ReturnType<typeof fakeTabs>; pair?: boolean } = {}) {
  const kv = new MemoryKV();
  const server = opts.server ?? fakeServer();
  const tabs = opts.tabs ?? fakeTabs();
  const clock = { now: 1_700_000_000_000 };
  let n = 0;
  const bg = new Background({
    kv,
    fetch: server.fetch,
    tabs: tabs.port,
    extensionId: EXT,
    now: () => clock.now,
    random: () => 0.5,
    newCaptureId: () => `cap_test_${++n}`,
  });
  if (opts.pair !== false) {
    const r = await bg.handleMessage({ type: 'pair', serverUrl: 'https://stagehand.example.com/', code: 'ABC-123-XYZ' }, POPUP);
    expect(r).toMatchObject({ ok: true });
  }
  return { kv, server, tabs, clock, bg };
}

async function settle(bg: Background): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 0));
    if (!(bg as unknown as { flushing: boolean }).flushing) {
      await new Promise((r) => setTimeout(r, 0));
      if (!(bg as unknown as { flushing: boolean }).flushing) return;
    }
  }
}

async function startOn(bg: Background, tabId = 7): Promise<string> {
  const r = (await bg.handleMessage({ type: 'start_capture', tabId, includeExisting: false }, POPUP)) as { ok: boolean; state: { capture: { captureId: string } } };
  expect(r.ok).toBe(true);
  return r.state.capture.captureId;
}

const batchMsg = (captureId: string, keys: string[]) => ({ type: 'capture_batch', captureId, messages: keys.map((k) => msg(k)) });

/* ------------------------------------------------------------------ pure modules */

describe('queue (pure)', () => {
  const entry = (k: string, workshopId = 'w1', captureId = 'cap_1'): QueueEntry => ({ workshopId, captureId, enqueuedAt: 0, msg: msg(k) });

  it('is bounded: when full, oldest entries are dropped and counted', () => {
    const incoming = Array.from({ length: QUEUE_MAX + 10 }, (_, i) => entry(`k${i}`));
    const r = enqueue([], [], incoming);
    expect(r.queue).toHaveLength(QUEUE_MAX);
    expect(r.dropped).toBe(10);
    expect(r.queue[0]!.msg.sourceKey).toBe('k10');
  });

  it('dedupes against queued and already-sent keys', () => {
    const r = enqueue([entry('a')], ['b'], [entry('a'), entry('b'), entry('c'), entry('c')]);
    expect(r.queue.map((e) => e.msg.sourceKey)).toEqual(['a', 'c']);
    expect(r.duplicates).toBe(3);
  });

  it('selectBatch: ≤ limit, single captureId, drops other-workshop entries', () => {
    const q = [entry('x', 'w0'), ...Array.from({ length: 120 }, (_, i) => entry(`k${i}`)), entry('z', 'w1', 'cap_2')];
    const s = selectBatch(q, 'w1', 100);
    expect(s.batch).toHaveLength(100);
    expect(s.mismatched.map((e) => e.msg.sourceKey)).toEqual(['x']);
    const s2 = selectBatch(q.slice(101), 'w1', 100);
    expect(s2.batch.map((e) => e.msg.sourceKey)).toEqual(['k100', 'k101', 'k102', 'k103', 'k104', 'k105', 'k106', 'k107', 'k108', 'k109', 'k110', 'k111', 'k112', 'k113', 'k114', 'k115', 'k116', 'k117', 'k118', 'k119']);
  });
});

describe('backoff (pure)', () => {
  it('exponential with jitter in [50%, 100%], capped at 60 s', () => {
    expect([1, 2, 3, 4, 5].map((a) => backoffDelay(a, () => 1))).toEqual([1000, 2000, 4000, 8000, 16000]);
    expect([1, 2, 3].map((a) => backoffDelay(a, () => 0))).toEqual([500, 1000, 2000]);
    expect(backoffDelay(20, () => 1)).toBe(60_000);
    expect(backoffDelay(20, () => 0)).toBe(30_000);
  });
});

describe('validation (pure)', () => {
  const capture = { captureId: 'cap_test_1', tabId: 7, platform: 'meet' as const, startedAt: 0, includeExisting: false, workshopId: 'w1' };
  const ctx = { extensionId: EXT, capture };

  it('rejects foreign extensions and web pages', () => {
    expect(validateRuntimeMessage({ type: 'get_state' }, { id: 'other' }, ctx)).toMatchObject({ ok: false, reason: 'foreign_sender' });
    expect(validateRuntimeMessage({ type: 'get_state' }, { url: 'https://evil.example' }, ctx)).toMatchObject({ ok: false });
  });

  it('popup commands only from extension pages', () => {
    expect(validateRuntimeMessage({ type: 'get_state' }, POPUP, ctx)).toMatchObject({ ok: true, kind: 'popup' });
    expect(validateRuntimeMessage({ type: 'unpair' }, tabSender(7), ctx)).toMatchObject({ ok: false, reason: 'invalid_payload' });
  });

  it('content messages only from the capture tab with the active captureId', () => {
    const m = batchMsg('cap_test_1', ['a']);
    expect(validateRuntimeMessage(m, tabSender(7), ctx)).toMatchObject({ ok: true, kind: 'content' });
    expect(validateRuntimeMessage(m, tabSender(8), ctx)).toMatchObject({ ok: false, reason: 'wrong_tab', stop: true });
    expect(validateRuntimeMessage(batchMsg('cap_other_9', ['a']), tabSender(7), ctx)).toMatchObject({ ok: false, reason: 'wrong_capture' });
    expect(validateRuntimeMessage(m, tabSender(7), { ...ctx, capture: null })).toMatchObject({ ok: false, reason: 'no_active_capture' });
  });

  it('rejects malformed payloads and non-everyone scope from content', () => {
    const bad = { type: 'capture_batch', captureId: 'cap_test_1', messages: [{ ...msg('a'), scope: 'private' }] };
    expect(validateRuntimeMessage(bad, tabSender(7), ctx)).toMatchObject({ ok: false, reason: 'invalid_payload' });
    expect(validateRuntimeMessage({ type: 'capture_batch' }, tabSender(7), ctx)).toMatchObject({ ok: false });
  });

  it('server URL normalisation: https required except localhost', () => {
    expect(normalizeServerUrl('https://s.example.com/')).toEqual({ baseUrl: 'https://s.example.com', originPattern: 'https://s.example.com/*' });
    expect(normalizeServerUrl('http://localhost:8787')).toEqual({ baseUrl: 'http://localhost:8787', originPattern: 'http://localhost/*' });
    expect(normalizeServerUrl('http://s.example.com')).toHaveProperty('error');
    expect(normalizeServerUrl('not a url')).toHaveProperty('error');
  });
});

/* ------------------------------------------------------------------ worker logic */

describe('background: pairing', () => {
  it('pairs with kind extension and never exposes the token in public state', async () => {
    const { server, bg, kv } = await setup();
    const pair = server.calls.find((c) => c.path === '/api/pair')!;
    expect(pair.body).toMatchObject({ code: 'ABC-123-XYZ', kind: 'extension' });
    const st = (await bg.handleMessage({ type: 'get_state' }, POPUP)) as { state: unknown };
    expect(JSON.stringify(st)).not.toContain('tok_secret_1');
    expect(JSON.stringify(st)).toContain('Intro to Docker');
    const { pairing } = await load(kv, ['pairing']);
    expect(pairing?.token).toBe('tok_secret_1');
  });

  it('rejects bad codes with a clear error', async () => {
    const server = fakeServer((p) => (p === '/api/pair' ? { status: 400, body: { error: 'invalid_code', message: 'bad' } } : undefined!));
    const { bg } = await setup({ server, pair: false });
    const r = await bg.handleMessage({ type: 'pair', serverUrl: 'https://s.example.com', code: 'WRONG-1' }, POPUP);
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/invalid|expired/) });
  });

  it('re-pairing to a different workshop stops capture and clears the queue', async () => {
    const server = fakeServer();
    const { bg, kv, tabs } = await setup({ server });
    const cap = await startOn(bg);
    server.setHandler((p) => (p === '/api/ingest/batch' ? { status: 503, body: { error: 'unavailable', message: 'down' } } : undefined!));
    await bg.handleMessage(batchMsg(cap, ['a', 'b']), tabSender(7));
    await settle(bg);
    expect((await load(kv, ['queue'])).queue).toHaveLength(2);
    server.setHandler((p) =>
      p === '/api/pair'
        ? { status: 200, body: { token: 'tok_2', clientId: 'cl_2', kind: 'extension', workshopId: 'w2', workshopTitle: 'Other', expiresAt: 0 } }
        : undefined!,
    );
    await bg.handleMessage({ type: 'pair', serverUrl: 'https://stagehand.example.com', code: 'NEWCODE-1' }, POPUP);
    const s = await load(kv, ['queue', 'capture', 'pairing', 'sentKeys']);
    expect(s.queue).toEqual([]);
    expect(s.sentKeys).toEqual([]);
    expect(s.capture).toBeNull();
    expect(s.pairing?.workshopId).toBe('w2');
    expect(tabs.stops).toContainEqual({ tabId: 7, captureId: cap });
  });
});

describe('background: capture lifecycle & isolation', () => {
  it('start injects config (no token) into the chosen tab', async () => {
    const { bg, tabs } = await setup();
    const cap = await startOn(bg);
    expect(tabs.injected).toEqual([{ tabId: 7, config: { captureId: cap, includeExisting: false } }]);
    expect(JSON.stringify(tabs.injected)).not.toContain('tok_');
  });

  it('refuses non-meeting tabs and unpaired state', async () => {
    const tabs = fakeTabs([{ id: 1, url: 'https://example.com/' }, { id: 7, url: 'https://meet.google.com/abc-defg-hij' }]);
    const { bg } = await setup({ tabs });
    expect(await bg.handleMessage({ type: 'start_capture', tabId: 1 }, POPUP)).toMatchObject({ ok: false });
    const fresh = await setup({ pair: false });
    expect(await fresh.bg.handleMessage({ type: 'start_capture', tabId: 7 }, POPUP)).toMatchObject({ ok: false, error: expect.stringMatching(/Pair/) });
  });

  it('starting on another tab stops the previous capture; old tab/captureId messages are rejected', async () => {
    const tabs = fakeTabs([{ id: 7, url: 'https://meet.google.com/abc-defg-hij' }, { id: 9, url: 'https://app.zoom.us/wc/123/join' }]);
    const { bg, server } = await setup({ tabs });
    const first = await startOn(bg, 7);
    const second = await startOn(bg, 9);
    expect(tabs.stops).toContainEqual({ tabId: 7, captureId: first });
    expect(await bg.handleMessage(batchMsg(first, ['old']), tabSender(7))).toMatchObject({ ok: false, stop: true });
    expect(await bg.handleMessage(batchMsg(second, ['x']), tabSender(7))).toMatchObject({ ok: false, error: 'wrong_tab' });
    expect(await bg.handleMessage(batchMsg(first, ['y']), tabSender(9))).toMatchObject({ ok: false, error: 'wrong_capture' });
    expect(await bg.handleMessage(batchMsg(second, ['ok1']), tabSender(9))).toMatchObject({ ok: true });
    await settle(bg);
    expect(server.delivered).toEqual(['ok1']);
  });

  it('popup commands from a content-script sender are rejected', async () => {
    const { bg, kv } = await setup();
    await startOn(bg);
    expect(await bg.handleMessage({ type: 'unpair' }, tabSender(7))).toMatchObject({ ok: false });
    expect((await load(kv, ['pairing'])).pairing).not.toBeNull();
  });

  it('stop clears the capture but keeps pairing, queue and dedupe state', async () => {
    const server = fakeServer();
    const { bg, kv, tabs, clock } = await setup({ server });
    const cap = await startOn(bg);
    server.setHandler((p) => (p === '/api/ingest/batch' ? 'network' : undefined!));
    await bg.handleMessage(batchMsg(cap, ['a']), tabSender(7));
    await settle(bg);
    await bg.handleMessage({ type: 'stop_capture' }, POPUP);
    const s = await load(kv, ['capture', 'pairing', 'queue', 'stats']);
    expect(s.capture).toBeNull();
    expect(s.pairing).not.toBeNull();
    expect(s.queue).toHaveLength(1);
    expect(s.stats.state).toBe('stopped');
    expect(tabs.stops).toContainEqual({ tabId: 7, captureId: cap });
    // queued messages from the stopped capture are still delivered later
    server.setHandler(null);
    clock.now += 120_000;
    await bg.flush();
    expect(server.delivered).toEqual(['a']);
  });

  it('unpair clears everything', async () => {
    const { bg, kv } = await setup();
    await startOn(bg);
    await bg.handleMessage({ type: 'unpair' }, POPUP);
    const s = await load(kv, ['capture', 'pairing', 'queue']);
    expect(s).toEqual({ capture: null, pairing: null, queue: [] });
  });

  it('tab closed or navigated away stops the capture; reload re-injects', async () => {
    const { bg, kv, tabs } = await setup();
    const cap = await startOn(bg);
    await bg.onTabUpdated(7, { status: 'complete' }, 'https://meet.google.com/abc-defg-hij');
    expect(tabs.injected).toHaveLength(2);
    expect(tabs.injected[1]!.config.captureId).toBe(cap);
    await bg.onTabUpdated(7, { url: 'https://www.google.com/' });
    expect((await load(kv, ['capture'])).capture).toBeNull();
    await startOn(bg);
    await bg.onTabRemoved(7);
    expect((await load(kv, ['capture'])).capture).toBeNull();
  });

  it('capture_ended from the content script stops capture with meeting_ended', async () => {
    const { bg, kv } = await setup();
    const cap = await startOn(bg);
    expect(await bg.handleMessage({ type: 'capture_ended', captureId: cap, reason: 'left' }, tabSender(7))).toMatchObject({ ok: true });
    const s = await load(kv, ['capture', 'stats']);
    expect(s.capture).toBeNull();
    expect(s.stats.state).toBe('meeting_ended');
  });

  it('health from frames is aggregated (best frame wins) and skip counts accumulate', async () => {
    const { bg } = await setup();
    const cap = await startOn(bg);
    const health = (state: string, frameId: number, priv = 0) =>
      bg.handleMessage(
        { type: 'capture_health', captureId: cap, platform: 'meet', state, detail: state, lastMessageObservedAt: null, skippedPrivateDelta: priv, skippedAmbiguousDelta: 1, skippedSelfDelta: 0 },
        tabSender(7, frameId),
      );
    await health('capturing', 3, 2);
    await health('not_in_meeting', 0, 1);
    const st = (await bg.handleMessage({ type: 'get_state' }, POPUP)) as { state: { stats: { state: string; skippedPrivate: number; skippedAmbiguous: number } } };
    expect(st.state.stats).toMatchObject({ state: 'capturing', skippedPrivate: 3, skippedAmbiguous: 2 });
  });
});

describe('background: delivery', () => {
  it('flushes immediately with Bearer token, captureId, sentAt', async () => {
    const { bg, server, clock } = await setup();
    const cap = await startOn(bg);
    await bg.handleMessage(batchMsg(cap, ['a', 'b']), tabSender(7));
    await settle(bg);
    const b = server.batches()[0]!;
    expect(b.auth).toBe('Bearer tok_secret_1');
    expect(b.body).toMatchObject({ captureId: cap, sentAt: clock.now });
    expect(b.body.messages.map((m: CapturedMessage) => m.sourceKey)).toEqual(['a', 'b']);
  });

  it('dedupes across retries: failures keep entries once; resends after success are dropped', async () => {
    const server = fakeServer();
    const { bg, kv, clock } = await setup({ server });
    const cap = await startOn(bg);
    server.setHandler((p) => (p === '/api/ingest/batch' ? { status: 500, body: { error: 'internal', message: 'x' } } : undefined!));
    await bg.handleMessage(batchMsg(cap, ['a', 'b']), tabSender(7));
    await settle(bg);
    await bg.handleMessage(batchMsg(cap, ['a', 'b']), tabSender(7)); // content re-sent the same keys
    await settle(bg);
    expect((await load(kv, ['queue'])).queue.map((e) => e.msg.sourceKey)).toEqual(['a', 'b']);
    server.setHandler(null);
    clock.now += 120_000;
    expect(await bg.flush()).toBe('idle');
    expect(server.delivered).toEqual(['a', 'b']);
    await bg.handleMessage(batchMsg(cap, ['a', 'b', 'c']), tabSender(7));
    await settle(bg);
    expect(server.delivered).toEqual(['a', 'b', 'c']);
  });

  it('retry schedule: exponential backoff gates attempts', async () => {
    const server = fakeServer((p) => (p === '/api/ingest/batch' ? 'network' : undefined!));
    const { bg, kv, clock } = await setup({ server });
    const cap = await startOn(bg);
    await bg.handleMessage(batchMsg(cap, ['a']), tabSender(7));
    await settle(bg);
    const d1 = (await load(kv, ['delivery'])).delivery;
    expect(d1.attempt).toBe(1);
    expect(d1.nextAttemptAt - clock.now).toBe(backoffDelay(1, () => 0.5)); // 750 ms
    expect(await bg.flush()).toBe('backoff');
    expect(server.batches()).toHaveLength(1);
    clock.now = d1.nextAttemptAt;
    expect(await bg.flush()).toBe('retry');
    const d2 = (await load(kv, ['delivery'])).delivery;
    expect(d2.attempt).toBe(2);
    expect(d2.nextAttemptAt - clock.now).toBe(backoffDelay(2, () => 0.5)); // 1500 ms
    const st = (await bg.handleMessage({ type: 'get_state' }, POPUP)) as { state: { backend: { reachable: boolean }; delivery: { lastResult: { ok: boolean } } } };
    expect(st.state.backend.reachable).toBe(false);
    expect(st.state.delivery.lastResult.ok).toBe(false);
  });

  it('413 splits the batch until it fits; oversize single message is dropped', async () => {
    const server = fakeServer((p, body) =>
      p === '/api/ingest/batch' && (body as { messages: unknown[] }).messages.length > 30 ? { status: 413, body: { error: 'too_large', message: 'big' } } : undefined!,
    );
    const { bg, kv } = await setup({ server });
    const cap = await startOn(bg);
    const keys = Array.from({ length: 100 }, (_, i) => `k${i}`);
    await bg.handleMessage(batchMsg(cap, keys), tabSender(7));
    await settle(bg);
    expect(server.delivered).toEqual(keys);
    expect(Math.max(...server.batches().filter((_, i) => i >= 2).map((c) => c.body.messages.length))).toBeLessThanOrEqual(30);
    expect(server.batches().every((c) => c.body.messages.length <= 100)).toBe(true);

    server.setHandler((p) => (p === '/api/ingest/batch' ? { status: 413, body: { error: 'too_large', message: 'big' } } : undefined!));
    await bg.handleMessage(batchMsg(cap, ['huge']), tabSender(7));
    await settle(bg);
    const s = await load(kv, ['queue', 'stats']);
    expect(s.queue).toEqual([]);
    expect(s.stats.droppedCount).toBe(1);
  });

  it('401/403 marks the pairing invalid and stops capture', async () => {
    const server = fakeServer((p) => (p === '/api/ingest/batch' ? { status: 401, body: { error: 'revoked', message: 'revoked' } } : undefined!));
    const { bg, kv, tabs } = await setup({ server });
    const cap = await startOn(bg);
    await bg.handleMessage(batchMsg(cap, ['a']), tabSender(7));
    await settle(bg);
    const s = await load(kv, ['pairing', 'capture', 'queue']);
    expect(s.pairing?.invalid).toBe(true);
    expect(s.capture).toBeNull();
    expect(tabs.stops).toContainEqual({ tabId: 7, captureId: cap });
    expect(await bg.flush()).toBe('not_paired');
    expect(await bg.handleMessage({ type: 'start_capture', tabId: 7 }, POPUP)).toMatchObject({ ok: false });
  });

  it('409 no_active_session keeps buffering and surfaces the state; recovers when a session exists', async () => {
    const server = fakeServer((p) =>
      p === '/api/ingest/batch'
        ? { status: 409, body: { error: 'no_active_session', message: 'none' } }
        : p === '/api/ingest/heartbeat'
          ? { status: 200, body: { ok: true, sessionId: null } }
          : undefined!,
    );
    const { bg, kv, clock } = await setup({ server });
    const cap = await startOn(bg);
    await bg.handleMessage(batchMsg(cap, ['a', 'b']), tabSender(7));
    await settle(bg);
    const s = await load(kv, ['queue', 'delivery', 'capture']);
    expect(s.queue).toHaveLength(2);
    expect(s.delivery.serverSession).toBe('no_active_session');
    expect(s.capture).not.toBeNull();
    server.setHandler(null); // teacher starts a session
    clock.now += HEARTBEAT_MIN_MS;
    await bg.heartbeat();
    await settle(bg);
    expect(server.delivered).toEqual(['a', 'b']);
    expect((await load(kv, ['delivery'])).delivery.serverSession).toBe('active');
  });

  it('entries for another workshop are dropped at flush time', async () => {
    const { bg, kv, server } = await setup();
    await kv.set({
      'stagehand.queue': [
        { workshopId: 'w_old', captureId: 'cap_old_1', enqueuedAt: 0, msg: msg('stale') },
        { workshopId: 'w1', captureId: 'cap_cur_1', enqueuedAt: 0, msg: msg('fresh') },
      ],
    });
    await bg.flush();
    expect(server.delivered).toEqual(['fresh']);
    expect((await load(kv, ['stats'])).stats.droppedCount).toBe(1);
  });

  it('queue bound: overflow drops oldest and increments droppedCount', async () => {
    const server = fakeServer((p) => (p === '/api/ingest/batch' ? 'network' : undefined!));
    const { bg, kv } = await setup({ server });
    const cap = await startOn(bg);
    for (let i = 0; i < 3; i++) {
      await bg.handleMessage(batchMsg(cap, Array.from({ length: 200 }, (_, j) => `k${i * 200 + j}`)), tabSender(7));
    }
    await settle(bg);
    const s = await load(kv, ['queue', 'stats']);
    expect(s.queue).toHaveLength(QUEUE_MAX);
    expect(s.stats.droppedCount).toBe(100);
    expect(s.queue[0]!.msg.sourceKey).toBe('k100');
  });

  it('heartbeat at most every 15 s while capturing, with health fields', async () => {
    const { bg, server, clock } = await setup();
    const cap = await startOn(bg); // forced heartbeat on start
    await settle(bg);
    const health = () =>
      bg.handleMessage(
        { type: 'capture_health', captureId: cap, platform: 'meet', state: 'capturing', detail: 'ok', lastMessageObservedAt: null, skippedPrivateDelta: 0, skippedAmbiguousDelta: 0, skippedSelfDelta: 0 },
        tabSender(7),
      );
    await health();
    await health();
    await settle(bg);
    const hb = () => server.calls.filter((c) => c.path === '/api/ingest/heartbeat');
    expect(hb()).toHaveLength(1);
    clock.now += HEARTBEAT_MIN_MS;
    await health();
    await settle(bg);
    expect(hb()).toHaveLength(2);
    expect(hb()[1]!.body).toMatchObject({ captureId: cap, platform: 'meet', state: 'capturing', bufferedCount: 0, droppedCount: 0 });
    expect(hb()[1]!.auth).toBe('Bearer tok_secret_1');
  });

  it('state survives a worker restart (new Background instance on the same storage)', async () => {
    const server = fakeServer((p) => (p === '/api/ingest/batch' ? 'network' : undefined!));
    const { bg, kv, tabs, clock } = await setup({ server });
    const cap = await startOn(bg);
    await bg.handleMessage(batchMsg(cap, ['a']), tabSender(7));
    await settle(bg);
    server.setHandler(null);
    const revived = new Background({ kv, fetch: server.fetch, tabs: tabs.port, extensionId: EXT, now: () => clock.now + 120_000, random: () => 0.5 });
    await revived.onAlarm();
    expect(server.delivered).toEqual(['a']);
    expect(await revived.handleMessage(batchMsg(cap, ['b']), tabSender(7))).toMatchObject({ ok: true });
  });
});
