import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveConnection, wsUrlFor } from '../src/api/live';
import { ApiClient, ApiRequestError } from '../src/api/client';
import { normalizeServerUrl } from '../src/config';
import { interpretEvent } from '../src/glasses/input';
import { FakeWebSocket, T0, asWsImpl, makeHub, makeSnapshot, mockFetch } from './helpers';

beforeEach(() => FakeWebSocket.reset());
afterEach(() => vi.useRealTimers());

describe('config', () => {
  it('normalises server URLs', () => {
    expect(normalizeServerUrl('192.168.1.4:8787/')).toBe('http://192.168.1.4:8787');
    expect(normalizeServerUrl('https://x.example.com/')).toBe('https://x.example.com');
    expect(normalizeServerUrl('ftp://x')).toBeNull();
    expect(normalizeServerUrl('   ')).toBeNull();
  });
  it('derives ws/wss URLs', () => {
    expect(wsUrlFor('http://a:8787')).toBe('ws://a:8787/ws');
    expect(wsUrlFor('https://a.example.com')).toBe('wss://a.example.com/ws');
  });
});

describe('api client', () => {
  it('maps HTTP errors to typed errors and calls onAuthError on 401', async () => {
    const f = mockFetch({ 'GET /api/me': () => ({ status: 401, body: { error: 'unauthorized', message: 'Bad token' } }) });
    let authErr: ApiRequestError | null = null;
    const api = new ApiClient({ baseUrl: 'http://s', token: 't', fetchImpl: f.impl, onAuthError: (e) => (authErr = e) });
    await expect(api.me()).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
    expect(authErr).not.toBeNull();
  });
  it('times out', async () => {
    const api = new ApiClient({
      baseUrl: 'http://s',
      timeoutMs: 20,
      fetchImpl: ((_u: string, init: RequestInit) =>
        new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))))) as unknown as typeof fetch,
    });
    await expect(api.health()).rejects.toMatchObject({ status: 0, code: 'timeout' });
  });
});

describe('live connection', () => {
  it('sends hello, tracks clock offset from ready/pong and delivers snapshots', () => {
    const snaps: number[] = [];
    let offset = 0;
    const live = new LiveConnection({
      baseUrl: 'http://s:8787',
      token: 'tok_0123456789',
      workshopId: 'w1',
      WebSocketImpl: asWsImpl(),
      events: { onSnapshot: (s) => snaps.push(s.seq), onState: () => undefined, onOffset: (o) => (offset = o), onAuthFailed: () => undefined },
    });
    live.start();
    const ws = FakeWebSocket.last;
    expect(ws.url).toBe('ws://s:8787/ws');
    ws.serverOpen();
    expect(ws.sent[0]).toMatchObject({ type: 'hello', token: 'tok_0123456789', workshopId: 'w1' });
    const now = Date.now();
    ws.serverSend({ type: 'ready', serverTime: now + 5000, clientTime: now, kind: 'plugin' });
    expect(Math.round(offset / 100)).toBe(50);
    ws.serverSend({ type: 'snapshot', snapshot: makeSnapshot({ seq: 7 }) });
    expect(snaps).toEqual([7]);
    expect(live.currentState).toBe('open');
    live.stop();
  });

  it('reconnects with backoff after a drop; auth close codes stop retrying', async () => {
    vi.useFakeTimers();
    const states: string[] = [];
    let authFailed = '';
    const live = new LiveConnection({
      baseUrl: 'http://s',
      token: 'tok_0123456789',
      workshopId: 'w1',
      WebSocketImpl: asWsImpl(),
      events: { onSnapshot: () => undefined, onState: (s) => states.push(s), onOffset: () => undefined, onAuthFailed: (m) => (authFailed = m) },
    });
    live.start();
    FakeWebSocket.last.serverClose(1006);
    expect(live.currentState).toBe('reconnecting');
    expect(FakeWebSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    FakeWebSocket.last.serverClose(4401, 'revoked');
    expect(live.currentState).toBe('auth_failed');
    expect(authFailed).toBe('revoked');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('hub: a reconnect snapshot replaces state wholesale; stale seq frames are ignored', () => {
    const { hub } = makeHub({ routes: { 'GET /api/workshops/w1': () => ({ body: { workshop: makeSnapshot().workshop, currentSession: makeSnapshot().session, clients: [] } }), 'GET /api/sessions/sess1/snapshot': () => ({ body: makeSnapshot({ seq: 1 }) }) } });
    hub.start();
    FakeWebSocket.last.accept(makeSnapshot({ seq: 10, messageCount: 10 }));
    expect(hub.state.snapshot?.seq).toBe(10);
    FakeWebSocket.last.serverSend({ type: 'snapshot', snapshot: makeSnapshot({ seq: 9, messageCount: 9 }) });
    expect(hub.state.snapshot?.seq).toBe(10);
    FakeWebSocket.last.serverClose(1006);
    expect(hub.state.live).toBe('reconnecting');
    expect(hub.state.offlineSince).not.toBeNull();
    hub.stop();
  });
});

describe('event interpretation', () => {
  it('treats a typeless envelope as a click but never scroll/foreground/exit', () => {
    expect(interpretEvent({ listEvent: {} as never })).toEqual({ type: 'click', index: 0 });
    expect(interpretEvent({ listEvent: { currentSelectItemIndex: 2 } as never })).toEqual({ type: 'click', index: 2 });
    expect(interpretEvent({ textEvent: {} as never })).toEqual({ type: 'click' });
    expect(interpretEvent({ sysEvent: {} as never })).toEqual({ type: 'click' });
    expect(interpretEvent({ sysEvent: { eventType: 'DOUBLE_CLICK_EVENT' } as never })).toEqual({ type: 'double' });
    expect(interpretEvent({ listEvent: { eventType: 1 } as never })).toEqual({ type: 'up' });
    expect(interpretEvent({ listEvent: { eventType: 2, currentSelectItemIndex: 1 } as never })).toEqual({ type: 'down', index: 1 });
    expect(interpretEvent({ sysEvent: { eventType: 4 } as never })).toEqual({ type: 'foreground' });
    expect(interpretEvent({ sysEvent: { eventType: 5 } as never })).toEqual({ type: 'background' });
    expect(interpretEvent({ sysEvent: { eventType: 6 } as never })).toEqual({ type: 'exit' });
    expect(interpretEvent({ sysEvent: { eventType: 7 } as never })).toEqual({ type: 'exit' });
    expect(interpretEvent({ sysEvent: { imuData: { x: 1 } } as never })).toBeNull();
    expect(interpretEvent({ sysEvent: { eventType: 8 } as never })).toBeNull();
    expect(interpretEvent({ sysEvent: { eventType: 'WEIRD' } as never })).toBeNull();
    expect(interpretEvent({})).toBeNull();
    expect(T0).toBeGreaterThan(0);
  });
});
