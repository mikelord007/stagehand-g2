import { MEET } from '../adapters/selectors.js';
import { isInCall, meetingKey, openChatPanel } from './meet.js';
import { PROMPT_CSS, markSvg } from './view.js';

/**
 * Always-on script for meet.google.com (declared in the manifest, top frame only).
 * When you join a call it offers, once per meeting, to start capturing the chat; pressing
 * Start opens Meet's chat panel and asks the service worker to start the capture in this tab.
 * It reads nothing from the page except "am I in a call" and never sees the pairing token.
 */

type PromptState = { ok: boolean; paired?: boolean; capturing?: boolean; error?: string };

let host: HTMLElement | null = null;
/** The meeting this join has been settled for (shown, started, or "Not now"). Forgotten when you leave the call. */
let settledFor: string | null = null;
let lastAskAt = 0;
let busy = false;
const RETRY_MS = 10_000;

function ask(type: 'prompt_state' | 'prompt_start'): Promise<PromptState> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type }, (r: PromptState | undefined) => {
        // Reading lastError marks it handled (the worker may be asleep or the extension reloaded).
        void chrome.runtime.lastError;
        resolve(r ?? { ok: false, error: 'The extension did not answer. Reload this tab.' });
      });
    } catch {
      resolve({ ok: false, error: 'The extension was reloaded. Refresh this tab.' });
    }
  });
}

function remove(): void {
  host?.remove();
  host = null;
}

function show(_key: string): void {
  remove();
  host = document.createElement('div');
  host.setAttribute('data-stagehand-prompt', '');
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = PROMPT_CSS;
  const card = document.createElement('div');
  card.className = 'card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'Stagehand: capture this meeting chat');

  const mark = document.createElement('span');
  mark.className = 'mark';
  mark.append(markSvg(document));

  const text = document.createElement('div');
  text.className = 'text';
  const title = document.createElement('p');
  title.className = 'title';
  title.textContent = 'Send this meeting’s chat to Stagehand?';
  const sub = document.createElement('p');
  sub.className = 'sub';
  sub.textContent = 'Only messages sent to everyone. The chat panel stays open.';
  text.append(title, sub);

  const actions = document.createElement('div');
  actions.className = 'actions';
  const later = document.createElement('button');
  later.type = 'button';
  later.className = 'btn';
  later.textContent = 'Not now';
  const start = document.createElement('button');
  start.type = 'button';
  start.className = 'btn primary';
  start.textContent = 'Start capture';
  actions.append(later, start);

  card.append(mark, text, actions);
  root.append(style, card);
  document.documentElement.append(host);

  later.addEventListener('click', () => remove()); // settled for this join; asked again next time you join
  start.addEventListener('click', () => {
    if (busy) return;
    busy = true;
    start.disabled = true;
    later.disabled = true;
    start.textContent = 'Starting…';
    void (async () => {
      await openChatPanel(document, MEET);
      const r = await ask('prompt_start');
      busy = false;
      actions.remove();
      if (r.ok) {
        card.classList.add('done');
        title.textContent = 'Capturing chat';
        sub.textContent = 'Stop any time from the Stagehand icon in the toolbar.';
        setTimeout(remove, 3500);
      } else {
        card.classList.add('failed');
        title.textContent = 'Capture did not start';
        sub.textContent = r.error ?? 'Open the Stagehand icon in the toolbar to see why.';
        setTimeout(remove, 8000);
      }
    })();
  });
}

async function tick(): Promise<void> {
  const key = meetingKey(window.location);
  if (!key || !isInCall(document, MEET)) {
    // Left the call (or not in one yet): the next join is offered again, also for the same meeting link.
    if (!busy) remove();
    settledFor = null;
    lastAskAt = 0;
    return;
  }
  if (settledFor === key) return;
  // Not paired yet, or the worker did not answer: look again in a while instead of giving up for the whole call.
  if (Date.now() - lastAskAt < RETRY_MS) return;
  lastAskAt = Date.now();
  const st = await ask('prompt_state');
  if (!st.ok || !st.paired) return;
  settledFor = key;
  if (st.capturing || !isInCall(document, MEET)) return;
  show(key);
}

setInterval(() => void tick(), 1500);
void tick();
