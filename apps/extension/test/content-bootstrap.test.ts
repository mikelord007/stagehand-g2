import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bootstrapContent, type RuntimeLike } from '../src/content/bootstrap.js';
import { CONTENT_CONFIG_KEY, CONTENT_GUARD, type ContentMessage } from '../src/messages.js';
import { loadFixture, MEET_LOC } from './helpers.js';

type Listener = Parameters<RuntimeLike['onMessage']['addListener']>[0];

function fakeRuntime() {
  const listeners = new Set<Listener>();
  const sent: ContentMessage[] = [];
  const runtime: RuntimeLike = {
    id: 'ext-id',
    sendMessage: vi.fn(async (m: ContentMessage) => {
      sent.push(m);
      return { ok: true };
    }),
    onMessage: {
      addListener: (l) => listeners.add(l),
      removeListener: (l) => listeners.delete(l),
    },
  };
  return { runtime, listeners, sent };
}

describe('content bootstrap', () => {
  let win: Record<string | symbol, unknown>;
  beforeEach(() => {
    loadFixture('meet-chat-basic.html');
    win = {};
  });

  it('does nothing without injected config', () => {
    const { runtime } = fakeRuntime();
    expect(bootstrapContent({ win, doc: document, getLocation: () => MEET_LOC, runtime })).toBeNull();
  });

  it('exits quietly in frames where no adapter detects a meeting', () => {
    const { runtime, listeners } = fakeRuntime();
    win[CONTENT_CONFIG_KEY] = { captureId: 'cap_abcdef01', includeExisting: false };
    const c = bootstrapContent({ win, doc: document, getLocation: () => ({ hostname: 'accounts.google.com', pathname: '/', href: '' }), runtime });
    expect(c).toBeNull();
    expect(listeners.size).toBe(0);
  });

  it('is idempotent when injected twice with the same captureId', () => {
    const { runtime, listeners } = fakeRuntime();
    win[CONTENT_CONFIG_KEY] = { captureId: 'cap_abcdef01', includeExisting: false };
    const a = bootstrapContent({ win, doc: document, getLocation: () => MEET_LOC, runtime });
    const b = bootstrapContent({ win, doc: document, getLocation: () => MEET_LOC, runtime });
    expect(a).not.toBeNull();
    expect(b).toBe(a);
    expect(listeners.size).toBe(1);
    a!.stop();
  });

  it('a new captureId replaces the previous run', () => {
    const { runtime, listeners } = fakeRuntime();
    win[CONTENT_CONFIG_KEY] = { captureId: 'cap_abcdef01', includeExisting: false };
    const a = bootstrapContent({ win, doc: document, getLocation: () => MEET_LOC, runtime })!;
    win[CONTENT_CONFIG_KEY] = { captureId: 'cap_abcdef02', includeExisting: false };
    const b = bootstrapContent({ win, doc: document, getLocation: () => MEET_LOC, runtime })!;
    expect(a.engine.isRunning).toBe(false);
    expect(b.engine.isRunning).toBe(true);
    expect(listeners.size).toBe(1);
    expect(win[CONTENT_GUARD]).toBe(b);
    b.stop();
  });

  it('stop message from the worker disconnects observer, timers and listeners; foreign senders ignored', () => {
    const { runtime, listeners } = fakeRuntime();
    win[CONTENT_CONFIG_KEY] = { captureId: 'cap_abcdef01', includeExisting: false };
    const c = bootstrapContent({ win, doc: document, getLocation: () => MEET_LOC, runtime })!;
    const l = [...listeners][0]!;
    l({ type: 'stagehand_stop', captureId: 'cap_abcdef01' }, { id: 'other-ext' });
    l({ type: 'stagehand_stop', captureId: 'cap_abcdef01' }, { id: 'ext-id', tab: { id: 1 } });
    l({ type: 'stagehand_stop', captureId: 'cap_stale_99' }, { id: 'ext-id' }); // stale stop for an older run
    expect(c.engine.isRunning).toBe(true);
    l({ type: 'stagehand_stop', captureId: 'cap_abcdef01' }, { id: 'ext-id' });
    expect(c.engine.isRunning).toBe(false);
    expect(listeners.size).toBe(0);
    expect(win[CONTENT_GUARD]).toBeUndefined();
  });

  it('stops itself when the worker answers { stop: true } (stale capture)', async () => {
    const { runtime } = fakeRuntime();
    runtime.sendMessage = vi.fn(async () => ({ ok: false, error: 'wrong_capture', stop: true }));
    win[CONTENT_CONFIG_KEY] = { captureId: 'cap_abcdef01', includeExisting: false };
    const c = bootstrapContent({ win, doc: document, getLocation: () => MEET_LOC, runtime })!;
    await new Promise((r) => setTimeout(r, 0));
    expect(c.engine.isRunning).toBe(false);
  });

  it('never receives or sends a token: outgoing messages contain no token field', () => {
    const { runtime, sent } = fakeRuntime();
    win[CONTENT_CONFIG_KEY] = { captureId: 'cap_abcdef01', includeExisting: true };
    const c = bootstrapContent({ win, doc: document, getLocation: () => MEET_LOC, runtime })!;
    expect(sent.length).toBeGreaterThan(0);
    expect(JSON.stringify(sent)).not.toMatch(/token/i);
    c.stop();
  });
});
