// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { Background, HEARTBEAT_MIN_MS, type TabInfo, type TabsPort } from '../src/background/controller.js';
import { backoffDelay } from '../src/background/backoff.js';
import { enqueue, QUEUE_MAX, selectBatch } from '../src/background/queue.js';
import { POSTED_IDS_MAX, rememberPosted } from '../src/background/outbox.js';
import { load, type PostedRecord, type QueueEntry } from '../src/background/state.js';
import { MemoryKV } from '../src/background/storage.js';
import { normalizeServerUrl, validateRuntimeMessage } from '../src/background/validate.js';
import type { CapturedMessage, ContentConfig, PostChatMsg } from '../src/messages.js';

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

type Handler = (path: string, body: unknown, auth: string | null) => { status: number; body: unknown } | 'network' | 'hang';

function fakeServer(custom?: Handler) {
  const calls: { path: string; url: string; method: string; body: { messages: CapturedMessage[] } & Record<string, unknown>; auth: string | null }[] = [];
  const delivered: string[] = [];
  const fallback: Handler = (path, body) => {
    if (path === '/api/pair')
      return { status: 200, body: { token: 'tok_secret_1', clientId: 'cl_1', kind: 'extension', workshopId: 'w1', workshopTitle: 'Intro to Docker', expiresAt: 0 } };
    if (path === '/api/ingest/batch') {
      const msgs = (body as { messages: CapturedMessage[] }).messages;
      return { status: 200, body: { accepted: msgs.length, duplicates: 0, rejected: [], sessionId: 's1' } };
    }
    if (path === '/api/ingest/heartbeat')
      return { status: 200, body: { ok: true, sessionId: 's1', outboxPending: 0, workshopId: 'w1', workshopTitle: 'Intro to Docker' } };
    if (path === '/api/ingest/outbox') return { status: 200, body: { items: [] } };
    if (path.startsWith('/api/ingest/outbox/') && path.endsWith('/result')) return { status: 200, body: { ok: true } };
    if (path === '/api/health') return { status: 200, body: { ok: true } };
    return { status: 404, body: { error: 'not_found', message: 'nope' } };
  };
  let handler: Handler = custom ?? fallback;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? null;
    calls.push({ path, url, method: init?.method ?? 'GET', body, auth });
    const r = handler(path, body, auth) ?? fallback(path, body, auth);
    if (r === 'network') throw new TypeError('Failed to fetch');
    if (r === 'hang') {
      // A long-poll that never answers; only an abort ends it.
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))),
      );
    }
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
  const posts: { tabId: number; frameId: number; msg: PostChatMsg }[] = [];
  let postReply: (msg: PostChatMsg) => Promise<unknown> = async () => ({ ok: true, error: null, detail: 'Posted via send button', dispatched: true });
  const port: TabsPort = {
    get: async (id) => tabs.get(id) ?? null,
    inject: async (tabId, config) => {
      if (!tabs.has(tabId)) throw new Error('No tab');
      injected.push({ tabId, config });
    },
    sendStop: async (tabId, captureId) => {
      stops.push({ tabId, captureId });
    },
    postChat: (tabId, frameId, msg) => {
      posts.push({ tabId, frameId, msg });
      return postReply(msg);
    },
  };
  return {
    port,
    tabs,
    injected,
    stops,
    posts,
    setPostReply(fn: (msg: PostChatMsg) => Promise<unknown>) {
      postReply = fn;
    },
  };
}

async function setup(opts: { server?: ReturnType<typeof fakeServer>; tabs?: ReturnType<typeof fakeTabs>; pair?: boolean; postReplyTimeoutMs?: number } = {}) {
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
    postReplyTimeoutMs: opts.postReplyTimeoutMs,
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
  const entry = (k: string, clientId: string | null = 'cl_1', captureId = 'cap_1'): QueueEntry => ({ clientId, captureId, enqueuedAt: 0, msg: msg(k) });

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

  it('selectBatch: ≤ limit, single captureId, drops other-pairing entries, keeps legacy (null) entries', () => {
    const q = [entry('x', 'cl_0'), ...Array.from({ length: 120 }, (_, i) => entry(`k${i}`)), entry('z', 'cl_1', 'cap_2')];
    const s = selectBatch(q, 'cl_1', 100);
    expect(s.batch).toHaveLength(100);
    expect(s.mismatched.map((e) => e.msg.sourceKey)).toEqual(['x']);
    const s2 = selectBatch(q.slice(101), 'cl_1', 100);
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
  const capture = { captureId: 'cap_test_1', tabId: 7, platform: 'meet' as const, startedAt: 0, includeExisting: false };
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

  it('pairing again (new client record) stops capture and clears the queue', async () => {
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
    expect(s.pairing?.clientId).toBe('cl_2');
    expect((await load(kv, ['workshop'])).workshop).toMatchObject({ id: 'w2', title: 'Other' });
    expect(tabs.stops).toContainEqual({ tabId: 7, captureId: cap });
  });
});

describe('background: paired to the account, follows the active workshop', () => {
  const heartbeatWith = (workshopId: string | null, workshopTitle: string | null): Handler => (p) =>
    p === '/api/ingest/heartbeat' ? { status: 200, body: { ok: true, sessionId: workshopId ? 's1' : null, outboxPending: 0, workshopId, workshopTitle } } : undefined!;

  it('stores only server + token in the pairing; the current workshop comes from the pair response', async () => {
    const { kv, bg } = await setup();
    const raw = (await kv.get(['stagehand.pairing']))['stagehand.pairing'] as Record<string, unknown>;
    expect(raw).not.toHaveProperty('workshopId');
    expect(raw).not.toHaveProperty('workshopTitle');
    expect(raw).toMatchObject({ serverUrl: 'https://stagehand.example.com', token: 'tok_secret_1', clientId: 'cl_1' });
    const st = await bg.getPublicState();
    expect(st.workshop).toMatchObject({ id: 'w1', title: 'Intro to Docker' });
    expect(st.workshop.updatedAt).not.toBeNull();
  });

  it('pairing works when the owner has no workshop yet (null workshop); capture can start and buffers', async () => {
    const server = fakeServer((p, b, a) =>
      p === '/api/pair'
        ? { status: 200, body: { token: 'tok_secret_1', clientId: 'cl_1', kind: 'extension', workshopId: null, workshopTitle: null, expiresAt: 0 } }
        : p === '/api/ingest/batch'
          ? { status: 409, body: { error: 'no_active_session', message: 'none' } }
          : heartbeatWith(null, null)(p, b, a),
    );
    const { bg, kv } = await setup({ server });
    expect((await bg.getPublicState()).workshop).toMatchObject({ id: null, title: null });
    const cap = await startOn(bg);
    await bg.handleMessage(batchMsg(cap, ['a']), tabSender(7));
    await settle(bg);
    const s = await load(kv, ['queue', 'delivery', 'capture', 'workshop']);
    expect(s.queue).toHaveLength(1);
    expect(s.delivery.serverSession).toBe('no_active_session');
    expect(s.capture).not.toBeNull();
    expect(s.workshop).toMatchObject({ id: null, title: null });
  });

  it('every heartbeat updates the current workshop; switching workshops keeps the capture and the queue', async () => {
    const server = fakeServer();
    const { bg, kv, clock } = await setup({ server });
    const cap = await startOn(bg);
    await settle(bg);
    expect((await bg.getPublicState()).workshop.title).toBe('Intro to Docker');

    server.setHandler((p, b, a) => (p === '/api/ingest/batch' ? 'network' : heartbeatWith('w2', 'Kubernetes basics')(p, b, a)));
    await bg.handleMessage(batchMsg(cap, ['a']), tabSender(7));
    clock.now += HEARTBEAT_MIN_MS;
    await bg.heartbeat();
    await settle(bg);
    let s = await load(kv, ['workshop', 'capture', 'queue', 'pairing']);
    expect(s.workshop).toEqual({ id: 'w2', title: 'Kubernetes basics', updatedAt: clock.now });
    expect(s.capture?.captureId).toBe(cap);
    expect(s.queue).toHaveLength(1);
    expect(s.pairing?.invalid).toBe(false);

    server.setHandler((p, b, a) => (p === '/api/ingest/batch' ? 'network' : heartbeatWith(null, null)(p, b, a)));
    clock.now += HEARTBEAT_MIN_MS;
    await bg.heartbeat();
    s = await load(kv, ['workshop', 'capture', 'queue', 'pairing']);
    expect(s.workshop).toMatchObject({ id: null, title: null, updatedAt: clock.now });
    expect(s.capture?.captureId).toBe(cap);

    // The queue goes to whatever workshop is active once there is one.
    server.setHandler(null);
    clock.now += 120_000;
    await bg.heartbeat();
    await settle(bg);
    await bg.flush();
    expect(server.delivered).toEqual(['a']);
    expect((await load(kv, ['workshop'])).workshop).toMatchObject({ id: 'w1', title: 'Intro to Docker' });
  });

  it('a heartbeat response without workshop fields (older server) keeps the last known workshop', async () => {
    const server = fakeServer();
    const { bg, kv, clock } = await setup({ server });
    await startOn(bg);
    await settle(bg);
    const before = (await load(kv, ['workshop'])).workshop;
    server.setHandler((p) => (p === '/api/ingest/heartbeat' ? { status: 200, body: { ok: true, sessionId: 's1', outboxPending: 0 } } : undefined!));
    clock.now += HEARTBEAT_MIN_MS;
    expect(await bg.heartbeat()).toBe(true);
    expect((await load(kv, ['workshop'])).workshop).toEqual(before);
  });

  it('state stored by the previous version (workshop-bound pairing) loads without pairing again', async () => {
    const kv = new MemoryKV();
    const server = fakeServer();
    const tabs = fakeTabs();
    const now = 1_700_000_000_000;
    await kv.set({
      'stagehand.pairing': {
        serverUrl: 'https://stagehand.example.com',
        token: 'tok_secret_1',
        clientId: 'cl_1',
        workshopId: 'w_old',
        workshopTitle: 'Old workshop',
        expiresAt: null,
        pairedAt: now - 1000,
        invalid: false,
        invalidReason: null,
      },
      'stagehand.capture': { captureId: 'cap_old_1', tabId: 7, platform: 'meet', startedAt: now - 500, includeExisting: false, workshopId: 'w_old' },
      'stagehand.queue': [{ workshopId: 'w_old', captureId: 'cap_old_1', enqueuedAt: now - 400, msg: msg('pending') }],
    });
    const bg = new Background({ kv, fetch: server.fetch, tabs: tabs.port, extensionId: EXT, now: () => now, random: () => 0.5 });

    const st = await bg.getPublicState();
    expect(st.pairing).toMatchObject({ serverUrl: 'https://stagehand.example.com', clientId: 'cl_1', invalid: false });
    expect(st.workshop).toEqual({ id: 'w_old', title: 'Old workshop', updatedAt: now - 1000 });
    expect(st.capture?.captureId).toBe('cap_old_1');
    expect(st.buffered).toBe(1);

    // The old capture keeps working: content messages are accepted, the queue is delivered.
    expect(await bg.handleMessage(batchMsg('cap_old_1', ['new']), tabSender(7))).toMatchObject({ ok: true });
    await settle(bg);
    await bg.flush();
    expect(server.delivered).toEqual(['pending', 'new']);
    expect(server.calls.find((c) => c.path === '/api/ingest/batch')!.auth).toBe('Bearer tok_secret_1');

    // The first heartbeat replaces the legacy title with the server's current workshop.
    expect(await bg.heartbeat(true)).toBe(true);
    expect((await bg.getPublicState()).workshop).toMatchObject({ id: 'w1', title: 'Intro to Docker', updatedAt: now });
  });

  it('pairing again to the same client record keeps capture and queue; unpair forgets the workshop', async () => {
    const server = fakeServer();
    const { bg, kv } = await setup({ server });
    const cap = await startOn(bg);
    server.setHandler((p) => (p === '/api/ingest/batch' ? 'network' : undefined!));
    await bg.handleMessage(batchMsg(cap, ['a']), tabSender(7));
    await settle(bg);
    await bg.handleMessage({ type: 'pair', serverUrl: 'https://stagehand.example.com', code: 'AGAIN-123' }, POPUP);
    const s = await load(kv, ['queue', 'capture']);
    expect(s.queue).toHaveLength(1);
    expect(s.capture?.captureId).toBe(cap);
    await bg.handleMessage({ type: 'unpair' }, POPUP);
    expect(await kv.get(['stagehand.workshop'])).toEqual({});
    expect((await bg.getPublicState()).workshop).toMatchObject({ id: null, title: null, updatedAt: null });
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

  it('entries from another pairing are dropped at flush time; entries are not tied to a workshop', async () => {
    const { bg, kv, server } = await setup();
    await kv.set({
      'stagehand.queue': [
        { clientId: 'cl_old', captureId: 'cap_old_1', enqueuedAt: 0, msg: msg('stale') },
        { clientId: 'cl_1', captureId: 'cap_cur_1', enqueuedAt: 0, msg: msg('fresh') },
      ],
    });
    await bg.flush();
    expect(server.delivered).toEqual(['fresh']);
    expect((await load(kv, ['stats'])).stats.droppedCount).toBe(1);
  });

  it('queue entries stored by older versions (workshopId, no clientId) are still delivered', async () => {
    const { bg, kv, server } = await setup();
    await kv.set({
      'stagehand.queue': [
        { workshopId: 'w_any', captureId: 'cap_old_1', enqueuedAt: 0, msg: msg('legacy1') },
        { workshopId: 'w_any', captureId: 'cap_old_1', enqueuedAt: 0, msg: msg('legacy2') },
      ],
    });
    await bg.flush();
    expect(server.delivered).toEqual(['legacy1', 'legacy2']);
    expect((await load(kv, ['stats'])).stats.droppedCount).toBe(0);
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
    const cap = await startOn(bg); // forced heartbeat on start ("starting")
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
    expect(hb()).toHaveLength(2); // start + the change to "capturing"; the repeat is rate limited
    clock.now += HEARTBEAT_MIN_MS;
    await health();
    await settle(bg);
    expect(hb()).toHaveLength(3);
    expect(hb()[2]!.body).toMatchObject({ captureId: cap, platform: 'meet', state: 'capturing', bufferedCount: 0, droppedCount: 0 });
    expect(hb()[2]!.auth).toBe('Bearer tok_secret_1');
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

/* ------------------------------------------------------------------ outbox */

interface Item {
  id: string;
  sessionId: string;
  alertId: string;
  text: string;
  createdAt: number;
}
const item = (id: string, text = 'Mount it with docker run -v $(pwd):/app'): Item => ({ id, sessionId: 's1', alertId: `al_${id}`, text, createdAt: 0 });

/** Server-side outbox model: items are handed out once per poll (lease); results are recorded. */
function withOutbox(server: ReturnType<typeof fakeServer>) {
  const pending: Item[] = [];
  const results: { id: string; body: { ok: boolean; error: string | null; detail: string } }[] = [];
  let outboxResponse: (() => ReturnType<Handler>) | null = null;
  server.setHandler((p, body) => {
    if (p === '/api/ingest/outbox') return outboxResponse?.() ?? { status: 200, body: { items: pending.splice(0) } };
    const m = /^\/api\/ingest\/outbox\/([^/]+)\/result$/.exec(p);
    if (m) {
      results.push({ id: decodeURIComponent(m[1]!), body: body as (typeof results)[number]['body'] });
      return { status: 200, body: { ok: true } };
    }
    if (p === '/api/ingest/heartbeat') return { status: 200, body: { ok: true, sessionId: 's1', outboxPending: pending.length } };
    return undefined!;
  });
  return {
    pending,
    results,
    polls: () => server.calls.filter((c) => c.path === '/api/ingest/outbox'),
    respondWith(fn: (() => ReturnType<Handler>) | null) {
      outboxResponse = fn;
    },
  };
}

/** Report frame health (so post_chat has a target frame). */
function reportCapturing(bg: Background, cap: string, tabId = 7, frameId = 0, state = 'capturing') {
  return bg.handleMessage(
    { type: 'capture_health', captureId: cap, platform: 'meet', state, detail: state, lastMessageObservedAt: null, skippedPrivateDelta: 0, skippedAmbiguousDelta: 0, skippedSelfDelta: 0 },
    tabSender(tabId, frameId),
  );
}

async function startCapturing(bg: Background, tabId = 7): Promise<string> {
  const cap = await startOn(bg, tabId);
  await reportCapturing(bg, cap, tabId);
  await bg.pollOutbox(); // let the loop started by Start finish its first (empty) poll
  return cap;
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe('background: outbox (post approved answers)', () => {
  it('long-polls with waitMs=25000 and the bearer token; posts to the captured tab and reports ok', async () => {
    const server = fakeServer();
    const ob = withOutbox(server);
    const { bg, tabs, kv } = await setup({ server });
    const cap = await startCapturing(bg);
    const poll = ob.polls()[0]!;
    expect(poll.method).toBe('GET');
    expect(new URL(poll.url).searchParams.get('waitMs')).toBe('25000');
    expect(poll.auth).toBe('Bearer tok_secret_1');

    ob.pending.push(item('ob_1'));
    expect(await bg.pollOutbox()).toBe('idle');
    expect(tabs.posts).toEqual([{ tabId: 7, frameId: 0, msg: { type: 'stagehand_post_chat', captureId: cap, id: 'ob_1', text: item('ob_1').text } }]);
    expect(JSON.stringify(tabs.posts)).not.toContain('tok_');
    expect(ob.results).toEqual([{ id: 'ob_1', body: { ok: true, error: null, detail: 'Posted via send button' } }]);
    const result = server.calls.find((c) => c.path === '/api/ingest/outbox/ob_1/result')!;
    expect(result.method).toBe('POST');
    expect(result.auth).toBe('Bearer tok_secret_1');
    const st = (await bg.handleMessage({ type: 'get_state' }, POPUP)) as { state: { outbox: { posted: number; failed: number } } };
    expect(st.state.outbox).toMatchObject({ posted: 1, failed: 0 });
    expect((await load(kv, ['postedIds'])).postedIds).toMatchObject([{ id: 'ob_1', outcome: 'posted' }]);
  });

  it('posts only into the captured tab, to the frame that shows the chat', async () => {
    const tabs = fakeTabs([{ id: 7, url: 'https://meet.google.com/abc-defg-hij' }, { id: 9, url: 'https://app.zoom.us/wc/123/join' }]);
    const server = fakeServer();
    const ob = withOutbox(server);
    const { bg } = await setup({ server, tabs });
    const cap = await startOn(bg, 9);
    await reportCapturing(bg, cap, 9, 0, 'not_in_meeting'); // zoom shell frame
    await reportCapturing(bg, cap, 9, 4, 'capturing'); // web-client iframe with the chat
    ob.pending.push(item('ob_1'), item('ob_2', 'second'));
    await bg.pollOutbox();
    expect(tabs.posts.map((p) => [p.tabId, p.frameId, p.msg.id])).toEqual([
      [9, 4, 'ob_1'],
      [9, 4, 'ob_2'],
    ]);
  });

  it('idempotency: a re-leased item that was already posted is reported ok without posting twice', async () => {
    const server = fakeServer();
    const ob = withOutbox(server);
    const { bg, tabs, kv } = await setup({ server });
    await startCapturing(bg);
    ob.pending.push(item('ob_1'));
    await bg.pollOutbox();
    // the result report got lost → lease expired → the server hands the item out again
    ob.pending.push(item('ob_1'));
    await bg.pollOutbox();
    expect(tabs.posts).toHaveLength(1);
    expect(ob.results.map((r) => r.body.ok)).toEqual([true, true]);
    expect(ob.results[1]!.body.detail).toMatch(/Already posted/);
    expect((await load(kv, ['outbox'])).outbox.posted).toBe(1); // not double counted
  });

  it('idempotency survives a worker restart (record is written before the page is touched)', async () => {
    const server = fakeServer();
    const ob = withOutbox(server);
    const { bg, tabs, kv, clock } = await setup({ server });
    const cap = await startCapturing(bg);
    tabs.setPostReply(() => new Promise(() => undefined)); // worker "dies" while the page posts
    ob.pending.push(item('ob_1'));
    void bg.pollOutbox();
    await tick();
    expect(tabs.posts).toHaveLength(1);
    expect((await load(kv, ['postedIds'])).postedIds).toMatchObject([{ id: 'ob_1', outcome: 'posting' }]);

    tabs.setPostReply(async () => ({ ok: true, error: null, detail: 'ok', dispatched: true }));
    const revived = new Background({ kv, fetch: server.fetch, tabs: tabs.port, extensionId: EXT, now: () => clock.now, random: () => 0.5 });
    await reportCapturing(revived, cap);
    ob.pending.push(item('ob_1'));
    await revived.pollOutbox();
    expect(tabs.posts).toHaveLength(1);
    expect(ob.results.at(-1)).toMatchObject({ id: 'ob_1', body: { ok: false, error: 'not_confirmed' } });
  });

  it('dispatched-but-unconfirmed is reported as failure and never retyped; not-dispatched failures can be retried', async () => {
    const server = fakeServer();
    const ob = withOutbox(server);
    const { bg, tabs, kv } = await setup({ server });
    await startCapturing(bg);
    tabs.setPostReply(async (m) =>
      m.id === 'ob_1'
        ? { ok: false, error: 'not_confirmed', detail: 'did not appear', dispatched: true }
        : { ok: false, error: 'no_chat_input', detail: 'panel closed', dispatched: false },
    );
    ob.pending.push(item('ob_1'), item('ob_2'));
    await bg.pollOutbox();
    expect(ob.results.map((r) => [r.id, r.body.error])).toEqual([
      ['ob_1', 'not_confirmed'],
      ['ob_2', 'no_chat_input'],
    ]);
    expect((await load(kv, ['postedIds'])).postedIds.map((r) => [r.id, r.outcome])).toEqual([['ob_1', 'unconfirmed']]);

    tabs.setPostReply(async () => ({ ok: true, error: null, detail: 'ok', dispatched: true })); // teacher opened the panel
    ob.pending.push(item('ob_1'), item('ob_2'));
    await bg.pollOutbox();
    expect(tabs.posts.map((p) => p.msg.id)).toEqual(['ob_1', 'ob_2', 'ob_2']);
    expect(ob.results.slice(2).map((r) => [r.id, r.body.ok])).toEqual([
      ['ob_1', false],
      ['ob_2', true],
    ]);
    const st = (await bg.handleMessage({ type: 'get_state' }, POPUP)) as { state: { outbox: { posted: number; failed: number; lastError: string } } };
    expect(st.state.outbox).toMatchObject({ posted: 1, failed: 2, lastError: 'no_chat_input' });
  });

  it('remembers at most 200 posted ids (oldest forgotten)', () => {
    let list: PostedRecord[] = [];
    for (let i = 0; i < 205; i++) list = rememberPosted(list, { id: `ob_${i}`, outcome: 'posted', at: i, error: null });
    expect(list).toHaveLength(POSTED_IDS_MAX);
    expect(list[0]!.id).toBe('ob_5');
    list = rememberPosted(list, { id: 'ob_5', outcome: 'unconfirmed', at: 999, error: 'x' });
    expect(list).toHaveLength(POSTED_IDS_MAX);
    expect(list.at(-1)).toMatchObject({ id: 'ob_5', outcome: 'unconfirmed' });
  });

  it('not capturing → reports not_capturing and posts nowhere', async () => {
    const server = fakeServer();
    const ob = withOutbox(server);
    const { bg, tabs, kv } = await setup({ server });
    await startCapturing(bg);
    await bg.handleMessage({ type: 'stop_capture' }, POPUP);
    const { pairing } = await load(kv, ['pairing']);
    const r = await bg.processOutboxItem(item('ob_9'), pairing!); // e.g. a poll that answered just after Stop
    expect(r).toMatchObject({ ok: false, error: 'not_capturing' });
    expect(tabs.posts).toEqual([]);
    expect(ob.results).toEqual([{ id: 'ob_9', body: expect.objectContaining({ ok: false, error: 'not_capturing' }) }]);
    expect(await bg.pollOutbox()).toBe('not_capturing');
  });

  it('no fresh report from the meeting page → not_capturing; content script missing → not_capturing', async () => {
    const server = fakeServer();
    const ob = withOutbox(server);
    const { bg, tabs, clock } = await setup({ server });
    await startCapturing(bg);
    clock.now += 60_000; // frame health is stale
    ob.pending.push(item('ob_1'));
    await bg.pollOutbox();
    expect(tabs.posts).toEqual([]);
    expect(ob.results[0]!.body.error).toBe('not_capturing');

    const { bg: bg2, tabs: tabs2 } = await setup({ server });
    await startCapturing(bg2);
    tabs2.setPostReply(() => Promise.reject(new Error('Could not establish connection. Receiving end does not exist.')));
    ob.pending.push(item('ob_2'));
    await bg2.pollOutbox();
    expect(ob.results.at(-1)).toMatchObject({ id: 'ob_2', body: { ok: false, error: 'not_capturing' } });
  });

  it('content reply timeout → timeout (treated as possibly posted); malformed reply → invalid_reply', async () => {
    const server = fakeServer();
    const ob = withOutbox(server);
    const { bg, tabs, kv } = await setup({ server, postReplyTimeoutMs: 20 });
    await startCapturing(bg);
    tabs.setPostReply(() => new Promise(() => undefined));
    ob.pending.push(item('ob_1'));
    await bg.pollOutbox();
    expect(ob.results[0]).toMatchObject({ id: 'ob_1', body: { ok: false, error: 'timeout' } });
    tabs.setPostReply(async () => ({ ok: 'yes' }));
    ob.pending.push(item('ob_2'));
    await bg.pollOutbox();
    expect(ob.results[1]).toMatchObject({ id: 'ob_2', body: { ok: false, error: 'invalid_reply' } });
    expect((await load(kv, ['postedIds'])).postedIds.map((r) => r.outcome)).toEqual(['unconfirmed', 'unconfirmed']);
  });

  it('items over 500 chars or not matching the contract are reported, not retried forever', async () => {
    const server = fakeServer();
    const ob = withOutbox(server);
    const { bg, tabs } = await setup({ server });
    await startCapturing(bg);
    ob.pending.push(item('ob_long', 'x'.repeat(501)), { id: 'ob_bad' } as Item, item('ob_ok'));
    expect(await bg.pollOutbox()).toBe('idle');
    expect(ob.results.map((r) => [r.id, r.body.error])).toEqual([
      ['ob_long', 'text_too_long'],
      ['ob_bad', 'invalid_item'],
      ['ob_ok', null],
    ]);
    expect(tabs.posts.map((p) => p.msg.id)).toEqual(['ob_ok']);
  });

  it('errors back off with the shared backoff helper; success resets it', async () => {
    const server = fakeServer();
    const ob = withOutbox(server);
    const { bg, kv, clock } = await setup({ server });
    await startCapturing(bg);
    ob.respondWith(() => ({ status: 503, body: { error: 'unavailable', message: 'down' } }));
    expect(await bg.pollOutbox()).toBe('retry');
    const o1 = (await load(kv, ['outbox'])).outbox;
    expect(o1.attempt).toBe(1);
    expect(o1.nextAttemptAt - clock.now).toBe(backoffDelay(1, () => 0.5));
    const before = ob.polls().length;
    expect(await bg.pollOutbox()).toBe('backoff');
    expect(ob.polls()).toHaveLength(before);
    clock.now = o1.nextAttemptAt;
    ob.respondWith(() => 'network');
    expect(await bg.pollOutbox()).toBe('retry');
    const o2 = (await load(kv, ['outbox'])).outbox;
    expect(o2.attempt).toBe(2);
    expect(o2.nextAttemptAt - clock.now).toBe(backoffDelay(2, () => 0.5));
    clock.now = o2.nextAttemptAt;
    ob.respondWith(null);
    expect(await bg.pollOutbox()).toBe('idle');
    expect((await load(kv, ['outbox'])).outbox).toMatchObject({ attempt: 0, nextAttemptAt: 0 });
  });

  it('401 on the outbox marks the pairing invalid and stops capture', async () => {
    const server = fakeServer();
    const ob = withOutbox(server);
    const { bg, kv } = await setup({ server });
    await startCapturing(bg);
    ob.respondWith(() => ({ status: 401, body: { error: 'revoked', message: 'revoked' } }));
    expect(await bg.pollOutbox()).toBe('unauthorized');
    const s = await load(kv, ['pairing', 'capture']);
    expect(s.pairing?.invalid).toBe(true);
    expect(s.capture).toBeNull();
  });

  it('heartbeat with outboxPending > 0 fetches immediately, even during backoff', async () => {
    const server = fakeServer();
    const ob = withOutbox(server);
    const { bg, kv, clock, tabs } = await setup({ server });
    const cap = await startCapturing(bg);
    ob.respondWith(() => 'network');
    await bg.pollOutbox();
    expect((await load(kv, ['outbox'])).outbox.nextAttemptAt).toBeGreaterThan(clock.now);
    ob.respondWith(null);
    ob.pending.push(item('ob_1'));
    const polls = ob.polls().length;
    clock.now += HEARTBEAT_MIN_MS;
    await reportCapturing(bg, cap); // fresh frame health; triggers the heartbeat
    for (let i = 0; i < 20 && ob.results.length === 0; i++) await tick();
    expect(ob.polls().length).toBe(polls + 2); // the poll that returned ob_1, then the next (empty) long-poll
    expect(tabs.posts.map((p) => p.msg.id)).toEqual(['ob_1']);
    expect(ob.results[0]!.body.ok).toBe(true);
  });

  it('stopping capture (or unpairing) aborts the long-poll and ends the loop', async () => {
    const server = fakeServer();
    const ob = withOutbox(server);
    const { bg } = await setup({ server });
    await startCapturing(bg);
    ob.respondWith(() => 'hang');
    const loop = bg.pollOutbox();
    await tick();
    const polls = ob.polls().length;
    await bg.handleMessage({ type: 'stop_capture' }, POPUP);
    expect(await loop).toBe('stopped');
    expect(await bg.pollOutbox()).toBe('not_capturing');
    expect(ob.polls()).toHaveLength(polls);

    await startOn(bg);
    const loop2 = bg.pollOutbox();
    await tick();
    await bg.handleMessage({ type: 'unpair' }, POPUP);
    expect(await loop2).toBe('stopped');
    expect(await bg.pollOutbox()).toBe('not_paired');
  });
});

describe('capture status reaches the server at once', () => {
  it('a state change from the meeting page is sent immediately, not at the next routine heartbeat', async () => {
    const { server, bg } = await setup();
    const cap = await startOn(bg);
    await settle(bg);
    const beats = () => server.calls.filter((c) => c.path === '/api/ingest/heartbeat').map((c) => (c.body as unknown as { state: string }).state);
    expect(beats()).toEqual(['not_in_meeting']); // "starting": nothing reported by the page yet
    const health = (state: string) =>
      bg.handleMessage(
        { type: 'capture_health', captureId: cap, platform: 'meet', state, detail: state, lastMessageObservedAt: null, skippedPrivateDelta: 0, skippedAmbiguousDelta: 0, skippedSelfDelta: 0 },
        tabSender(7),
      );
    // Milliseconds later the page reports it is capturing: no chat message is needed for the app to hear it.
    await health('capturing');
    await settle(bg);
    expect(beats()).toEqual(['not_in_meeting', 'capturing']);
    // The same state again is not re-sent (routine heartbeats are still rate limited).
    await health('capturing');
    await settle(bg);
    expect(beats()).toEqual(['not_in_meeting', 'capturing']);
    await health('no_chat_panel');
    await settle(bg);
    expect(beats()).toEqual(['not_in_meeting', 'capturing', 'no_chat_panel']);
  });
});
