import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { meetAdapter } from '../src/adapters/meet.js';
import { harness, loadFixture, MEET_LOC, type Harness } from './helpers.js';

let h: Harness | null = null;
afterEach(() => {
  h?.engine.stop();
  h = null;
  vi.useRealTimers();
});

function start(fixture: string, opts: Parameters<typeof harness>[2] = {}): Harness {
  loadFixture(fixture);
  h = harness(meetAdapter, MEET_LOC, opts);
  h.engine.start();
  return h;
}

function list(): Element {
  return document.querySelector('aside [aria-live="polite"], [role="complementary"] [role="list"]')!;
}

function appendMeetMessage(sender: string, time: string, text: string): void {
  const g = document.createElement('div');
  g.setAttribute('data-sender-name', sender);
  g.setAttribute('data-formatted-timestamp', time);
  const m = document.createElement('div');
  m.setAttribute('data-message-text', text);
  m.textContent = text;
  g.appendChild(m);
  list().appendChild(g);
}

describe('meet adapter: detection & state', () => {
  it('detects only meet.google.com', () => {
    loadFixture('meet-chat-basic.html');
    expect(meetAdapter.detect(MEET_LOC, document)).toBe(true);
    expect(meetAdapter.detect({ ...MEET_LOC, hostname: 'evil.example.com' }, document)).toBe(false);
  });

  it('missing chat panel → no_chat_panel, toast outside panel not captured', () => {
    loadFixture('meet-no-panel.html');
    const r = meetAdapter.inspect(document, MEET_LOC);
    expect(r.state).toBe('no_chat_panel');
    expect(r.messages).toEqual([]);
  });

  it('unrecognised message structure → unsupported_layout', () => {
    loadFixture('meet-unknown-layout.html');
    const r = meetAdapter.inspect(document, MEET_LOC);
    expect(r.state).toBe('unsupported_layout');
    expect(r.messages).toEqual([]);
  });

  it('lobby → not_in_meeting; landing URL → not_in_meeting', () => {
    loadFixture('meet-lobby.html');
    expect(meetAdapter.inspect(document, MEET_LOC).state).toBe('not_in_meeting');
    loadFixture('meet-chat-basic.html');
    expect(meetAdapter.inspect(document, { ...MEET_LOC, pathname: '/' }).state).toBe('not_in_meeting');
  });

  it('"You left the meeting" screen → meeting_ended', () => {
    loadFixture('meet-ended.html');
    expect(meetAdapter.inspect(document, MEET_LOC).state).toBe('meeting_ended');
  });

  it('a chat message containing "you left the meeting" does not end the capture', () => {
    loadFixture('meet-chat-basic.html');
    appendMeetMessage('Alice Chen', '10:30 AM', 'You left the meeting');
    expect(meetAdapter.inspect(document, MEET_LOC).state).toBe('capturing');
  });

  it('empty chat panel → capturing with no messages', () => {
    loadFixture('meet-chat-basic.html');
    list().innerHTML = '';
    const r = meetAdapter.inspect(document, MEET_LOC);
    expect(r.state).toBe('capturing');
    expect(r.messages).toEqual([]);
  });
});

describe('meet adapter: parsing', () => {
  it('normal messages: authors, time labels, text, scope; toast outside the panel ignored', () => {
    loadFixture('meet-chat-basic.html');
    const r = meetAdapter.inspect(document, MEET_LOC);
    expect(r.state).toBe('capturing');
    expect(r.messages.map((m) => [m.authorName, m.timeLabel, m.text, m.scope, m.isSelf])).toEqual([
      ['Alice Chen', '10:01 AM', 'Hi everyone, ready when you are', 'everyone', false],
      ['Bob Diaz', '10:02 AM', "I can't hear you", 'everyone', false],
      ['You', '10:02 AM', 'Testing my microphone now', 'everyone', true],
      ['Carol Evans', '10:03 AM', "I can't hear you", 'everyone', false],
    ]);
    expect(r.messages.every((m) => m.identityQuality === 'display_name' && m.nativeId === null)).toBe(true);
    expect(r.messages.some((m) => m.text.includes('toast'))).toBe(false);
  });

  it('grouped messages inherit the group sender and time (structural strategy)', () => {
    loadFixture('meet-chat-grouped.html');
    const r = meetAdapter.inspect(document, MEET_LOC);
    expect(r.state).toBe('capturing');
    expect(r.messages.map((m) => [m.nativeId, m.authorName, m.timeLabel, m.text])).toEqual([
      ['m-101', 'Dana Fox', '10:05 AM', 'Which port should the dev server use?'],
      ['m-102', 'Dana Fox', '10:05 AM', "I'm getting EADDRINUSE on 3000"],
      ['m-103', 'Dana Fox', '10:05 AM', '+1'],
      ['m-104', 'Evan Gray', '10:06 AM', 'Same error here'],
      ['m-105', 'You', '10:06 AM', 'Try port 3001'],
    ]);
    expect(r.messages[4]!.isSelf).toBe(true);
  });

  it('platform participant id → identityQuality platform_id', () => {
    loadFixture('meet-chat-basic.html');
    list().querySelector('[data-sender-name="Alice Chen"]')!.setAttribute('data-sender-id', 'participants/42');
    const m = meetAdapter.inspect(document, MEET_LOC).messages[0]!;
    expect(m.identityQuality).toBe('platform_id');
    expect(m.authorId).toBe('participants/42');
  });

  it('bounds output to the last 200 message nodes', () => {
    loadFixture('meet-chat-basic.html');
    for (let i = 0; i < 250; i++) appendMeetMessage('Alice Chen', '10:40 AM', `msg ${i}`);
    const r = meetAdapter.inspect(document, MEET_LOC);
    expect(r.messages).toHaveLength(200);
    expect(r.messages.at(-1)!.text).toBe('msg 249');
  });
});

describe('meet capture engine', () => {
  it('forwards normal messages and excludes the teacher\'s own ("You")', () => {
    const t = start('meet-chat-basic.html');
    expect(t.texts()).toEqual(['Hi everyone, ready when you are', "I can't hear you", "I can't hear you"]);
    expect(t.batches().map((m) => m.authorName)).toEqual(['Alice Chen', 'Bob Diaz', 'Carol Evans']);
    expect(t.engine.totals.skippedSelf).toBe(1);
  });

  it('identical text from different authors yields separate messages with distinct keys', () => {
    const t = start('meet-chat-basic.html');
    const same = t.batches().filter((m) => m.text === "I can't hear you");
    expect(same).toHaveLength(2);
    expect(new Set(same.map((m) => m.sourceKey)).size).toBe(2);
  });

  it('repeated DOM mutations / rescans yield no duplicate emits', () => {
    const t = start('meet-chat-basic.html');
    const n = t.batches().length;
    for (let i = 0; i < 5; i++) {
      document.querySelector('.video-grid')!.setAttribute('data-x', String(i));
      t.engine.scanNow();
    }
    expect(t.batches()).toHaveLength(n);
  });

  it('container rerender (identical copy of the whole list) yields no duplicates', () => {
    const t = start('meet-chat-basic.html');
    const n = t.batches().length;
    const l = list();
    l.replaceWith(l.cloneNode(true));
    t.engine.scanNow();
    expect(t.batches()).toHaveLength(n);
    t.engine.stop();
    // also for the native-id strategy
    const g = start('meet-chat-grouped.html');
    const n2 = g.batches().length;
    const l2 = document.querySelector('[role="complementary"] [role="list"]')!;
    l2.replaceWith(l2.cloneNode(true));
    g.engine.scanNow();
    expect(g.batches()).toHaveLength(n2);
  });

  it('a genuine repeated message from the same author yields a second message', () => {
    const t = start('meet-chat-basic.html');
    const before = t.texts().filter((x) => x === "I can't hear you").length;
    const carol = list().querySelector('[data-sender-name="Carol Evans"]')!;
    const again = document.createElement('div');
    again.setAttribute('data-message-text', "I can't hear you");
    again.textContent = "I can't hear you";
    carol.appendChild(again);
    t.engine.scanNow();
    expect(t.texts().filter((x) => x === "I can't hear you")).toHaveLength(before + 1);
  });

  it('grouped messages are emitted with inherited author/time', () => {
    const t = start('meet-chat-grouped.html');
    expect(t.batches().map((m) => [m.authorName, m.originalTimestamp, m.text])).toEqual([
      ['Dana Fox', '10:05 AM', 'Which port should the dev server use?'],
      ['Dana Fox', '10:05 AM', "I'm getting EADDRINUSE on 3000"],
      ['Dana Fox', '10:05 AM', '+1'],
      ['Evan Gray', '10:06 AM', 'Same error here'],
    ]);
    expect(t.batches()[0]!.sourceKey).toBe('n:meet:m-101');
  });

  it('starts from "now" by default: existing history is skipped, new messages forwarded', () => {
    const t = start('meet-chat-basic.html', { includeExisting: false });
    expect(t.batches()).toHaveLength(0);
    appendMeetMessage('Dana Fox', '10:20 AM', 'new after start');
    t.engine.scanNow();
    expect(t.texts()).toEqual(['new after start']);
  });

  it('history baseline is taken when the chat panel first becomes readable', () => {
    loadFixture('meet-chat-basic.html');
    const panel = document.querySelector('aside')!;
    const parent = panel.parentElement!;
    panel.remove();
    h = harness(meetAdapter, MEET_LOC, { includeExisting: false });
    h.engine.start();
    expect(h.engine.state).toBe('no_chat_panel');
    parent.appendChild(panel); // teacher opens the panel: previous messages are history
    h.engine.scanNow();
    expect(h.batches()).toHaveLength(0);
    appendMeetMessage('Dana Fox', '10:21 AM', 'fresh one');
    h.engine.scanNow();
    expect(h.texts()).toEqual(['fresh one']);
  });

  it('ignores messages whose text is still empty, then forwards them once filled', () => {
    const t = start('meet-chat-basic.html', { includeExisting: false });
    const g = document.createElement('div');
    g.setAttribute('data-sender-name', 'Evan Gray');
    g.setAttribute('data-formatted-timestamp', '10:22 AM');
    const m = document.createElement('div');
    m.setAttribute('data-message-text', '');
    g.appendChild(m);
    list().appendChild(g);
    t.engine.scanNow();
    expect(t.batches()).toHaveLength(0);
    m.textContent = 'now with text';
    t.engine.scanNow();
    expect(t.texts()).toEqual(['now with text']);
  });

  it('MutationObserver triggers a throttled scan', async () => {
    vi.useFakeTimers();
    const t = start('meet-chat-basic.html', { includeExisting: false });
    appendMeetMessage('Dana Fox', '10:23 AM', 'observed');
    await Promise.resolve(); // deliver mutation records
    expect(t.batches()).toHaveLength(0);
    vi.advanceTimersByTime(300);
    expect(t.texts()).toEqual(['observed']);
  });

  it('nodes outside the chat panel are never captured (no panel + toast)', () => {
    const t = start('meet-no-panel.html');
    expect(t.engine.state).toBe('no_chat_panel');
    expect(t.batches()).toHaveLength(0);
    expect(t.health().at(-1)!.state).toBe('no_chat_panel');
  });

  it('unsupported layout reported via health, nothing captured', () => {
    const t = start('meet-unknown-layout.html');
    expect(t.batches()).toHaveLength(0);
    expect(t.health().at(-1)!.state).toBe('unsupported_layout');
  });

  it('meeting end → capture_ended and engine stops', () => {
    const t = start('meet-chat-basic.html');
    loadFixture('meet-ended.html');
    t.engine.scanNow();
    expect(t.sent.at(-1)).toMatchObject({ type: 'capture_ended', captureId: 'cap_test_0001' });
    expect(t.engine.isRunning).toBe(false);
  });

  it('leaving the meeting URL ends the capture after a grace period', () => {
    let now = 1_000_000;
    const t = start('meet-chat-basic.html', { now: () => now });
    t.loc = { ...MEET_LOC, pathname: '/' };
    t.engine.scanNow();
    expect(t.engine.isRunning).toBe(true);
    now += 9000;
    t.engine.scanNow();
    expect(t.engine.isRunning).toBe(false);
    expect(t.sent.at(-1)!.type).toBe('capture_ended');
  });
});

beforeEach(() => {
  document.documentElement.innerHTML = '<head></head><body></body>';
});

describe('meet adapter: empty chat', () => {
  it("an empty chat with Meet's notice is capturing, not an unknown layout", () => {
    document.body.innerHTML = `
      <div role="toolbar"><button aria-label="Leave call">leave</button></div>
      <aside aria-label="In-call messages">
        <div aria-live="polite"><div class="n1"><span>Messages can only be seen by people in the call when the message is sent. All messages are deleted when the call ends.</span></div></div>
        <textarea aria-label="Send a message"></textarea>
      </aside>`;
    expect(meetAdapter.inspect(document, MEET_LOC)).toMatchObject({ state: 'capturing', messages: [] });
  });
});
