import { afterEach, describe, expect, it, vi } from 'vitest';
import { meetAdapter } from '../src/adapters/meet.js';
import { toPlainChatText } from '../src/adapters/post.js';
import { zoomAdapter } from '../src/adapters/zoom.js';
import { bootstrapContent, type RuntimeLike } from '../src/content/bootstrap.js';
import { CONTENT_CONFIG_KEY, type ContentMessage } from '../src/messages.js';
import { harness, loadFixture, MEET_LOC, ZOOM_LOC, type Harness } from './helpers.js';

/**
 * postChat against SYNTHETIC fixtures. The "platform" behaviour (what happens when the send
 * button is clicked / Enter is pressed) is simulated by the helpers below — this proves the
 * adapter logic, not that the selectors match live Meet/Zoom.
 */

const FAST = { confirmTimeoutMs: 200, enableTimeoutMs: 100, pollMs: 10 };
const ANSWER = 'Use docker run -v $(pwd):/app to mount the current folder.';

let h: Harness | null = null;
afterEach(() => {
  h?.engine.stop();
  h = null;
});

const meetInput = () => document.querySelector<HTMLTextAreaElement>('aside textarea')!;
const meetSend = () => document.querySelector<HTMLButtonElement>('aside button[aria-label="Send a message"]')!;

function appendMeetOwn(text: string): void {
  const g = document.createElement('div');
  g.setAttribute('data-sender-name', 'You');
  g.setAttribute('data-formatted-timestamp', '10:05 AM');
  const m = document.createElement('div');
  m.setAttribute('data-message-text', text);
  m.textContent = text;
  g.appendChild(m);
  document.querySelector('aside [aria-live="polite"]')!.appendChild(g);
}

/** Simulated Meet: clicking send posts the composer's value as an own message and clears it. */
function simulateMeet(): { inputEvents: string[] } {
  const inputEvents: string[] = [];
  meetInput().addEventListener('input', () => inputEvents.push(meetInput().value));
  meetSend().addEventListener('click', () => {
    const v = meetInput().value.trim();
    if (!v) return;
    appendMeetOwn(v);
    meetInput().value = '';
  });
  return { inputEvents };
}

function appendZoomOwn(text: string): void {
  const item = document.createElement('div');
  item.className = 'chat-item-container';
  item.innerHTML =
    '<div class="chat-item__chat-info"><span class="chat-item__sender">Me</span> <span class="chat-item__receiver">Everyone</span> <span class="chat-item__chat-info-time-stamp">10:06 AM</span></div><div class="chat-message__text-box"></div>';
  item.querySelector('.chat-message__text-box')!.textContent = text;
  document.querySelector('#chat-list-content')!.appendChild(item);
}

describe('meet postChat', () => {
  it('types via native setter + input event, clicks send, confirms the own message', async () => {
    loadFixture('meet-chat-basic.html');
    const { inputEvents } = simulateMeet();
    const r = await meetAdapter.postChat({ doc: document, location: MEET_LOC }, ANSWER, FAST);
    expect(r).toEqual({ ok: true, error: null, detail: 'Posted via send button', dispatched: true });
    expect(inputEvents).toEqual([ANSWER]);
    const own = meetAdapter.inspect(document, MEET_LOC).messages.filter((m) => m.isSelf);
    expect(own.at(-1)?.text).toBe(ANSWER);
  });

  it('bypasses an instance-level value override (how React tracks controlled inputs)', async () => {
    loadFixture('meet-chat-basic.html');
    simulateMeet();
    const el = meetInput();
    const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!;
    let tracked = '';
    Object.defineProperty(el, 'value', {
      configurable: true,
      get: () => proto.get!.call(el),
      set: (v: string) => {
        tracked = v;
        proto.set!.call(el, v);
      },
    });
    let sawChange = false;
    el.addEventListener('input', () => {
      sawChange = el.value !== tracked; // React fires onChange only when DOM value ≠ tracked value
    });
    await meetAdapter.postChat({ doc: document, location: MEET_LOC }, ANSWER, FAST);
    expect(sawChange).toBe(true);
  });

  it('chat panel closed → no_chat_input; never opens panels', async () => {
    loadFixture('meet-no-panel.html');
    const before = document.body.innerHTML;
    const r = await meetAdapter.postChat({ doc: document, location: MEET_LOC }, ANSWER, FAST);
    expect(r).toMatchObject({ ok: false, error: 'no_chat_input', dispatched: false });
    expect(document.body.innerHTML).toBe(before);
  });

  it('panel open but composer missing → no_chat_input', async () => {
    loadFixture('meet-chat-basic.html');
    document.querySelector('aside .composer')!.remove();
    const r = await meetAdapter.postChat({ doc: document, location: MEET_LOC }, ANSWER, FAST);
    expect(r).toMatchObject({ ok: false, error: 'no_chat_input' });
  });

  it('send clicked but nothing appears → not_confirmed (dispatched)', async () => {
    loadFixture('meet-chat-basic.html');
    const r = await meetAdapter.postChat({ doc: document, location: MEET_LOC }, ANSWER, FAST);
    expect(r).toMatchObject({ ok: false, error: 'not_confirmed', dispatched: true });
  });

  it('a pre-existing own message with the same text does not count as confirmation', async () => {
    loadFixture('meet-chat-basic.html');
    appendMeetOwn(ANSWER);
    const r = await meetAdapter.postChat({ doc: document, location: MEET_LOC }, ANSWER, FAST);
    expect(r).toMatchObject({ ok: false, error: 'not_confirmed' });
  });

  it('does not overwrite a draft the teacher is typing', async () => {
    loadFixture('meet-chat-basic.html');
    meetInput().value = 'half-typed thought';
    const click = vi.fn();
    meetSend().addEventListener('click', click);
    const r = await meetAdapter.postChat({ doc: document, location: MEET_LOC }, ANSWER, FAST);
    expect(r).toMatchObject({ ok: false, error: 'chat_input_busy', dispatched: false });
    expect(meetInput().value).toBe('half-typed thought');
    expect(click).not.toHaveBeenCalled();
  });

  it('plain text only: newlines/control chars collapsed; > 500 chars → text_too_long', async () => {
    expect(toPlainChatText('line one\n\nline\ttwo\u0007 ')).toBe('line one line two');
    loadFixture('meet-chat-basic.html');
    const { inputEvents } = simulateMeet();
    const r = await meetAdapter.postChat({ doc: document, location: MEET_LOC }, 'First,\ncheck the port.\r\nThen retry.', FAST);
    expect(r.ok).toBe(true);
    expect(inputEvents).toEqual(['First, check the port. Then retry.']);
    const long = await meetAdapter.postChat({ doc: document, location: MEET_LOC }, 'x'.repeat(501), FAST);
    expect(long).toMatchObject({ ok: false, error: 'text_too_long', dispatched: false });
    expect(await meetAdapter.postChat({ doc: document, location: MEET_LOC }, ' \n ', FAST)).toMatchObject({ error: 'empty_text' });
  });

  it('no send button → dispatches Enter on the composer', async () => {
    loadFixture('meet-chat-basic.html');
    meetSend().remove();
    const keys: string[] = [];
    meetInput().addEventListener('keydown', (e) => {
      keys.push(e.key);
      if (e.key === 'Enter') {
        appendMeetOwn(meetInput().value);
        meetInput().value = '';
      }
    });
    const r = await meetAdapter.postChat({ doc: document, location: MEET_LOC }, ANSWER, FAST);
    expect(r).toMatchObject({ ok: true, detail: 'Posted via Enter' });
    expect(keys).toEqual(['Enter']);
  });
});

describe('zoom postChat', () => {
  it('textarea: waits for the send button to enable after input, clicks it, confirms', async () => {
    loadFixture('zoom-chat-basic.html');
    const input = document.querySelector<HTMLTextAreaElement>('.chat-box textarea')!;
    const btn = document.querySelector<HTMLButtonElement>('button.chat-box__send-btn')!;
    expect(btn.disabled).toBe(true);
    input.addEventListener('input', () => setTimeout(() => (btn.disabled = input.value === ''), 20));
    btn.addEventListener('click', () => {
      appendZoomOwn(input.value);
      input.value = '';
    });
    const r = await zoomAdapter.postChat({ doc: document, location: ZOOM_LOC }, ANSWER, FAST);
    expect(r).toMatchObject({ ok: true, detail: 'Posted via send button' });
  });

  it('contenteditable composer without send button: inserts text and presses Enter', async () => {
    loadFixture('zoom-chat-rtf.html');
    const editor = document.querySelector<HTMLElement>('.chat-rtf-box__editor')!;
    const inputs: string[] = [];
    editor.addEventListener('input', () => inputs.push(editor.textContent ?? ''));
    editor.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      appendZoomOwn(editor.textContent ?? '');
      editor.textContent = '';
    });
    const r = await zoomAdapter.postChat({ doc: document, location: ZOOM_LOC }, ANSWER, FAST);
    expect(r).toMatchObject({ ok: true, detail: 'Posted via Enter' });
    expect(inputs).toEqual([ANSWER]);
  });

  it('Enter does nothing and there is no button → send_button_missing', async () => {
    loadFixture('zoom-chat-rtf.html');
    const r = await zoomAdapter.postChat({ doc: document, location: ZOOM_LOC }, ANSWER, FAST);
    expect(r).toMatchObject({ ok: false, error: 'send_button_missing', dispatched: true });
  });

  it('chat panel closed → no_chat_input', async () => {
    loadFixture('zoom-no-panel.html');
    const r = await zoomAdapter.postChat({ doc: document, location: ZOOM_LOC }, ANSWER, FAST);
    expect(r).toMatchObject({ ok: false, error: 'no_chat_input' });
  });
});

describe('posted answers are never re-ingested', () => {
  it('meet: the posted own message is skipped (counted as own), other messages still flow', async () => {
    loadFixture('meet-chat-basic.html');
    simulateMeet();
    h = harness(meetAdapter, MEET_LOC, { includeExisting: false });
    h.engine.start();
    h.engine.markOwnPost(ANSWER);
    expect((await meetAdapter.postChat({ doc: document, location: MEET_LOC }, ANSWER, FAST)).ok).toBe(true);
    h.engine.scanNow();
    expect(h.texts()).not.toContain(ANSWER);
    expect(h.engine.totals.skippedSelf).toBe(1);
  });

  it('even if the platform does not label it as own, a just-posted text is not forwarded (once)', () => {
    loadFixture('meet-chat-basic.html');
    h = harness(meetAdapter, MEET_LOC, { includeExisting: false });
    h.engine.start();
    h.engine.markOwnPost(ANSWER);
    const add = (sender: string, text: string) => {
      const g = document.createElement('div');
      g.setAttribute('data-sender-name', sender);
      g.setAttribute('data-formatted-timestamp', '10:07 AM');
      const m = document.createElement('div');
      m.setAttribute('data-message-text', text);
      g.appendChild(m);
      document.querySelector('aside [aria-live="polite"]')!.appendChild(g);
    };
    add('Teacher Name', ANSWER); // our post, rendered with the teacher's display name
    h.engine.scanNow();
    expect(h.texts()).toEqual([]);
    add('Bob Diaz', ANSWER); // a participant pasting the same text later is a real message
    h.engine.scanNow();
    expect(h.texts()).toEqual([ANSWER]);
  });

  it('zoom: own "Me" post is skipped', async () => {
    loadFixture('zoom-chat-rtf.html');
    const editor = document.querySelector<HTMLElement>('.chat-rtf-box__editor')!;
    editor.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        appendZoomOwn(editor.textContent ?? '');
        editor.textContent = '';
      }
    });
    h = harness(zoomAdapter, ZOOM_LOC, { includeExisting: false });
    h.engine.start();
    expect((await zoomAdapter.postChat({ doc: document, location: ZOOM_LOC }, ANSWER, FAST)).ok).toBe(true);
    h.engine.scanNow();
    expect(h.texts()).toEqual([]);
    expect(h.engine.totals.skippedSelf).toBe(1);
  });
});

describe('content bootstrap: post_chat', () => {
  type Listener = Parameters<RuntimeLike['onMessage']['addListener']>[0];
  function setup() {
    loadFixture('meet-chat-basic.html');
    simulateMeet();
    const listeners = new Set<Listener>();
    const sent: ContentMessage[] = [];
    const runtime: RuntimeLike = {
      id: 'ext-id',
      sendMessage: vi.fn(async (m: ContentMessage) => {
        sent.push(m);
        return { ok: true };
      }),
      onMessage: { addListener: (l) => listeners.add(l), removeListener: (l) => listeners.delete(l) },
    };
    const win: Record<string | symbol, unknown> = { [CONTENT_CONFIG_KEY]: { captureId: 'cap_abcdef01', includeExisting: false } };
    const c = bootstrapContent({ win, doc: document, getLocation: () => MEET_LOC, runtime, postOptions: FAST })!;
    return { c, listener: [...listeners][0]!, sent };
  }
  const postMsg = (captureId = 'cap_abcdef01', text = ANSWER) => ({ type: 'stagehand_post_chat', captureId, id: 'ob_1', text });

  it('posts on a valid request from the worker and replies asynchronously', async () => {
    const { c, listener, sent } = setup();
    const reply = new Promise((resolve) => expect(listener(postMsg(), { id: 'ext-id' }, resolve)).toBe(true));
    expect(await reply).toMatchObject({ ok: true, dispatched: true });
    c.engine.scanNow();
    expect(sent.flatMap((m) => (m.type === 'capture_batch' ? m.messages : [])).map((m) => m.text)).not.toContain(ANSWER);
    c.stop();
  });

  it('ignores other senders, content-script senders and other captureIds', () => {
    const { c, listener } = setup();
    const respond = vi.fn();
    expect(listener(postMsg(), { id: 'other-ext' }, respond)).toBeUndefined();
    expect(listener(postMsg(), { id: 'ext-id', tab: { id: 3 } }, respond)).toBeUndefined();
    expect(listener(postMsg('cap_other_99'), { id: 'ext-id' }, respond)).toBeUndefined();
    expect(meetInput().value).toBe('');
    c.stop();
  });

  it('two requests are serialised (never interleaved in the composer)', async () => {
    const { c, listener } = setup();
    const a = new Promise((r) => listener(postMsg(undefined, 'first answer'), { id: 'ext-id' }, r));
    const b = new Promise((r) => listener(postMsg(undefined, 'second answer'), { id: 'ext-id' }, r));
    expect(await a).toMatchObject({ ok: true });
    expect(await b).toMatchObject({ ok: true });
    const own = meetAdapter.inspect(document, MEET_LOC).messages.filter((m) => m.isSelf).map((m) => m.text);
    expect(own.slice(-2)).toEqual(['first answer', 'second answer']);
    c.stop();
  });
});
