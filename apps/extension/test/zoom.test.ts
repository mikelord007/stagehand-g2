import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyReceiver, zoomAdapter } from '../src/adapters/zoom.js';
import { harness, loadFixture, ZOOM_LOC, type Harness } from './helpers.js';

let h: Harness | null = null;
beforeEach(() => {
  document.documentElement.innerHTML = '<head></head><body></body>';
});
afterEach(() => {
  h?.engine.stop();
  h = null;
});

function start(fixture: string, opts: Parameters<typeof harness>[2] = {}): Harness {
  h?.engine.stop();
  loadFixture(fixture);
  h = harness(zoomAdapter, ZOOM_LOC, opts);
  h.engine.start();
  return h;
}

function list(): Element {
  return document.querySelector('#chat-list-content')!;
}

function item(sender: string | null, receiver: string | null, time: string | null, text: string): HTMLElement {
  const el = document.createElement('div');
  el.className = 'chat-item-container';
  if (sender) {
    const info = document.createElement('div');
    info.className = 'chat-item__chat-info';
    info.innerHTML = `<span class="chat-item__sender"></span> <span class="chat-item__receiver"></span> <span class="chat-item__chat-info-time-stamp"></span>`;
    info.querySelector('.chat-item__sender')!.textContent = sender;
    info.querySelector('.chat-item__receiver')!.textContent = receiver ?? '';
    info.querySelector('.chat-item__chat-info-time-stamp')!.textContent = time ?? '';
    el.appendChild(info);
  }
  const t = document.createElement('div');
  t.className = 'chat-message__text-box';
  t.textContent = text;
  el.appendChild(t);
  return el;
}

describe('zoom adapter: detection & state', () => {
  it('detects the web client on any zoom.us frame, but not the shell frame embedding it', () => {
    loadFixture('zoom-chat-basic.html');
    expect(zoomAdapter.detect(ZOOM_LOC, document)).toBe(true);
    expect(zoomAdapter.detect({ ...ZOOM_LOC, hostname: 'pwa.zoom.us' }, document)).toBe(true);
    expect(zoomAdapter.detect({ ...ZOOM_LOC, hostname: 'zoom.us.evil.com' }, document)).toBe(false);
    // The path is not trusted to say where the meeting is: any zoom.us frame is inspected.
    expect(zoomAdapter.detect({ ...ZOOM_LOC, pathname: '/profile' }, document)).toBe(true);
    loadFixture('zoom-shell.html');
    expect(zoomAdapter.detect(ZOOM_LOC, document)).toBe(false);
  });

  it('missing chat panel → no_chat_panel', () => {
    loadFixture('zoom-no-panel.html');
    expect(zoomAdapter.inspect(document, ZOOM_LOC)).toMatchObject({ state: 'no_chat_panel', messages: [] });
  });

  it('unrecognised chat structure → unsupported_layout', () => {
    loadFixture('zoom-unknown-layout.html');
    expect(zoomAdapter.inspect(document, ZOOM_LOC)).toMatchObject({ state: 'unsupported_layout', messages: [] });
  });

  it('pre-join screen → not_in_meeting; ended dialog → meeting_ended', () => {
    loadFixture('zoom-prejoin.html');
    expect(zoomAdapter.inspect(document, ZOOM_LOC).state).toBe('not_in_meeting');
    loadFixture('zoom-ended.html');
    expect(zoomAdapter.inspect(document, ZOOM_LOC).state).toBe('meeting_ended');
  });

  it('chat text mentioning "this meeting has ended" never ends capture', () => {
    loadFixture('zoom-chat-basic.html');
    list().appendChild(item('Bob Diaz', 'Everyone', '10:30 AM', 'This meeting has ended? no, still going'));
    expect(zoomAdapter.inspect(document, ZOOM_LOC).state).toBe('capturing');
  });

  it('receiver classification', () => {
    expect(classifyReceiver('Everyone')).toBe('everyone');
    expect(classifyReceiver('to Everyone')).toBe('everyone');
    expect(classifyReceiver('Alice (Direct Message)')).toBe('private');
    expect(classifyReceiver('Me (Privately)')).toBe('private');
    expect(classifyReceiver('Me')).toBe('private');
    expect(classifyReceiver('Hosts and panelists')).toBe('ambiguous');
    expect(classifyReceiver('Bob')).toBe('ambiguous');
    expect(classifyReceiver(null)).toBe('ambiguous');
    expect(classifyReceiver('Everyone in Waiting Room')).toBe('ambiguous');
  });
});

describe('zoom adapter: parsing', () => {
  it('normal + grouped messages: follow-up items inherit sender/receiver/time', () => {
    loadFixture('zoom-chat-basic.html');
    const r = zoomAdapter.inspect(document, ZOOM_LOC);
    expect(r.state).toBe('capturing');
    expect(r.messages.map((m) => [m.authorName, m.timeLabel, m.text, m.scope, m.isSelf])).toEqual([
      ['Alice Chen', '10:01 AM', 'Hello from Alice', 'everyone', false],
      ['Alice Chen', '10:01 AM', 'Is the slide deck shared somewhere?', 'everyone', false],
      ['Bob Diaz', '10:02 AM', 'Your audio is cutting out', 'everyone', false],
      ['Carol Evans', '10:02 AM', 'Your audio is cutting out', 'everyone', false],
      ['Me', '10:03 AM', 'Switching microphones, one moment', 'everyone', true],
    ]);
  });

  it('aria-label fallback with native ids', () => {
    loadFixture('zoom-chat-aria.html');
    const r = zoomAdapter.inspect(document, ZOOM_LOC);
    expect(r.messages.map((m) => [m.nativeId, m.authorName, m.scope, m.isSelf, m.text])).toEqual([
      ['z-1', 'Alice Chen', 'everyone', false, 'build fails with exit code 137'],
      ['z-2', 'Bob Diaz', 'private', false, 'dm text'],
      ['z-3', 'Me', 'everyone', true, 'check your memory limit'],
    ]);
  });

  it('grouped follow-up of a private message stays private', () => {
    loadFixture('zoom-chat-private.html');
    const r = zoomAdapter.inspect(document, ZOOM_LOC);
    const followUp = r.messages.find((m) => m.text === 'private follow-up in the same group')!;
    expect(followUp).toMatchObject({ authorName: 'Bob Diaz', scope: 'private' });
  });
});

describe('zoom capture engine', () => {
  it('forwards normal + grouped messages, excludes "Me"', () => {
    const t = start('zoom-chat-basic.html');
    expect(t.batches().map((m) => [m.authorName, m.text])).toEqual([
      ['Alice Chen', 'Hello from Alice'],
      ['Alice Chen', 'Is the slide deck shared somewhere?'],
      ['Bob Diaz', 'Your audio is cutting out'],
      ['Carol Evans', 'Your audio is cutting out'],
    ]);
    expect(t.engine.totals.skippedSelf).toBe(1);
    expect(t.batches().every((m) => m.platform === 'zoom' && m.scope === 'everyone')).toBe(true);
  });

  it('identical text from different authors → separate messages', () => {
    const t = start('zoom-chat-basic.html');
    const same = t.batches().filter((m) => m.text === 'Your audio is cutting out');
    expect(same.map((m) => m.authorName)).toEqual(['Bob Diaz', 'Carol Evans']);
    expect(new Set(same.map((m) => m.sourceKey)).size).toBe(2);
  });

  it('repeated DOM mutations/rescans → no duplicates', () => {
    const t = start('zoom-chat-basic.html');
    const n = t.batches().length;
    for (let i = 0; i < 5; i++) {
      list().setAttribute('data-scroll', String(i));
      t.engine.scanNow();
    }
    expect(t.batches()).toHaveLength(n);
  });

  it('container rerender (identical copy) → no duplicates', () => {
    const t = start('zoom-chat-basic.html');
    const n = t.batches().length;
    const l = list();
    l.replaceWith(l.cloneNode(true));
    t.engine.scanNow();
    const panel = document.querySelector('.chat-container')!;
    panel.replaceWith(panel.cloneNode(true));
    t.engine.scanNow();
    expect(t.batches()).toHaveLength(n);
  });

  it('genuine repeat from the same author (grouped follow-up, same minute) → second message', () => {
    const t = start('zoom-chat-basic.html');
    list().appendChild(item('Bob Diaz', 'Everyone', '10:05 AM', '+1'));
    list().appendChild(item(null, null, null, '+1'));
    t.engine.scanNow();
    const plusOnes = t.batches().filter((m) => m.text === '+1');
    expect(plusOnes).toHaveLength(2);
    expect(plusOnes.every((m) => m.authorName === 'Bob Diaz')).toBe(true);
    expect(new Set(plusOnes.map((m) => m.sourceKey)).size).toBe(2);
  });

  it('private/DM messages excluded and ambiguous scope skipped — both counted', () => {
    const t = start('zoom-chat-private.html');
    expect(t.texts()).toEqual(['public question about step 3', 'second public message']);
    expect(t.engine.totals.skippedPrivate).toBe(4);
    expect(t.engine.totals.skippedAmbiguous).toBe(3);
    t.engine.sendHealth();
    const hl = t.health();
    expect(hl.reduce((a, x) => a + x.skippedPrivateDelta, 0)).toBe(4);
    expect(hl.reduce((a, x) => a + x.skippedAmbiguousDelta, 0)).toBe(3);
    // deltas are not re-counted on the next report
    t.engine.sendHealth();
    expect(t.health().at(-1)!.skippedPrivateDelta).toBe(0);
  });

  it('existing history skipped on start (default), only new messages forwarded', () => {
    const t = start('zoom-chat-basic.html', { includeExisting: false });
    expect(t.batches()).toHaveLength(0);
    expect(t.engine.totals.skippedSelf).toBe(0);
    list().appendChild(item('Dana Fox', 'Everyone', '10:09 AM', 'my build passed'));
    t.engine.scanNow();
    expect(t.texts()).toEqual(['my build passed']);
  });

  it('no chat panel and unsupported layout are reported in health', () => {
    expect(start('zoom-no-panel.html').health().at(-1)!.state).toBe('no_chat_panel');
    expect(start('zoom-unknown-layout.html').health().at(-1)!.state).toBe('unsupported_layout');
    expect(h!.batches()).toHaveLength(0);
  });

  it('meeting ended dialog → capture_ended', () => {
    const t = start('zoom-chat-basic.html');
    loadFixture('zoom-ended.html');
    t.engine.scanNow();
    expect(t.sent.at(-1)!.type).toBe('capture_ended');
    expect(t.engine.isRunning).toBe(false);
  });
});
