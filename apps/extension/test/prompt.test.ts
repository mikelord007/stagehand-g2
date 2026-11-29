import { describe, expect, it } from 'vitest';
import { MEET } from '../src/adapters/selectors.js';
import { validateRuntimeMessage } from '../src/background/validate.js';
import { isChatOpen, isInCall, meetingKey, openChatPanel } from '../src/prompt/meet.js';

const EXT = 'ext-id';

describe('join prompt: page checks', () => {
  it('reads the meeting code only from a meeting URL', () => {
    expect(meetingKey({ pathname: '/abc-defg-hij' })).toBe('abc-defg-hij');
    expect(meetingKey({ pathname: '/ABC-defg-hij/' })).toBe('abc-defg-hij');
    expect(meetingKey({ pathname: '/landing' })).toBeNull();
    expect(meetingKey({ pathname: '/' })).toBeNull();
  });

  it('is in a call only when the Leave call control is there', () => {
    document.body.innerHTML = '<button aria-label="Join now">Join now</button>';
    expect(isInCall(document, MEET)).toBe(false);
    document.body.innerHTML = '<button aria-label="Leave call"></button>';
    expect(isInCall(document, MEET)).toBe(true);
  });

  it("opens the chat with Meet's own button, and leaves an open chat alone", async () => {
    document.body.innerHTML = '<button aria-label="Chat with everyone" aria-pressed="false"></button><div id="side"></div>';
    const btn = document.querySelector('button')!;
    let clicks = 0;
    btn.addEventListener('click', () => {
      clicks++;
      document.getElementById('side')!.innerHTML = '<textarea aria-label="Send a message"></textarea>';
    });
    expect(isChatOpen(document, MEET)).toBe(false);
    expect(await openChatPanel(document, MEET, 300)).toBe(true);
    expect(clicks).toBe(1);
    expect(await openChatPanel(document, MEET, 300)).toBe(true);
    expect(clicks).toBe(1); // already open: not toggled shut
  });

  it('reports false when the chat button is not found (nothing is clicked)', async () => {
    document.body.innerHTML = '<button aria-label="Leave call"></button>';
    expect(await openChatPanel(document, MEET, 150)).toBe(false);
  });
});

describe('join prompt: messages to the worker', () => {
  const ctx = { extensionId: EXT, capture: null };
  const top = (url: string, frameId = 0) => ({ id: EXT, url, tab: { id: 7 }, frameId });

  it('accepts prompt commands only from the top frame of a meeting tab', () => {
    expect(validateRuntimeMessage({ type: 'prompt_state' }, top('https://meet.google.com/abc-defg-hij'), ctx)).toMatchObject({ ok: true, kind: 'prompt', tabId: 7 });
    expect(validateRuntimeMessage({ type: 'prompt_start' }, top('https://meet.google.com/abc-defg-hij'), ctx)).toMatchObject({ ok: true, kind: 'prompt' });
    expect(validateRuntimeMessage({ type: 'prompt_start' }, top('https://evil.example/abc-defg-hij'), ctx)).toMatchObject({ ok: false, reason: 'not_a_meeting_tab' });
    expect(validateRuntimeMessage({ type: 'prompt_start' }, top('https://meet.google.com/abc-defg-hij', 3), ctx)).toMatchObject({ ok: false, reason: 'not_a_meeting_tab' });
    expect(validateRuntimeMessage({ type: 'prompt_start' }, { id: 'other', url: 'https://meet.google.com/x', tab: { id: 7 } }, ctx)).toMatchObject({ ok: false, reason: 'foreign_sender' });
  });

  it('a page cannot pair, unpair or stop through the prompt channel', () => {
    for (const type of ['pair', 'unpair', 'stop_capture', 'get_state']) {
      expect(validateRuntimeMessage({ type }, top('https://meet.google.com/abc-defg-hij'), ctx)).toMatchObject({ ok: false });
    }
  });
});
