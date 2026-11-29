import { normalizeWhitespace } from '@stagehand/shared';
import { POST_TEXT_MAX, type PostChatResult } from '../protocol.js';
import { queryFirst } from './dom.js';
import type { InspectResult, LocationLike } from './types.js';

/**
 * Types a teacher-approved answer into the meeting chat composer and sends it.
 *
 * Platform-agnostic: the Meet/Zoom adapters supply the panel finder and the (UNVERIFIED)
 * selectors from selectors.ts. Steps:
 *   1. normalise to one line of plain text (≤ {@link POST_TEXT_MAX} chars);
 *   2. find the composer INSIDE the open chat panel — never opens panels (`no_chat_input`);
 *      refuses to overwrite text the teacher is typing (`chat_input_busy`);
 *   3. insert the text the way React-style apps register it (native value setter + `input`
 *      event for <textarea>/<input>; `execCommand('insertText')` for contenteditable);
 *   4. click the send button, or dispatch Enter if there is no usable button;
 *   5. confirm that one more own message ("You"/"Me") with exactly that text is in the chat
 *      list within `confirmTimeoutMs` (`not_confirmed` otherwise).
 */

export interface PostContext {
  doc: Document;
  location: LocationLike;
}

export interface PostOptions {
  /** How long to wait for the new own message to appear (default 5 s). */
  confirmTimeoutMs?: number;
  /** How long to wait for a disabled send button to become enabled after input (default 1.5 s). */
  enableTimeoutMs?: number;
  pollMs?: number;
}

export interface PostSpec {
  inspect(doc: Document, location: LocationLike): InspectResult;
  findPanel(doc: Document): Element | null;
  inputSelectors: readonly string[];
  sendSelectors: readonly string[];
}

// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** One line of plain text: control characters removed, all whitespace (incl. newlines) collapsed. */
export function toPlainChatText(text: string): string {
  return normalizeWhitespace(text.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' '));
}

const fail = (error: string, detail: string, dispatched = false): PostChatResult => ({ ok: false, error, detail: detail.slice(0, 200), dispatched });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function isTextControl(el: Element): el is HTMLTextAreaElement | HTMLInputElement {
  return el.tagName === 'TEXTAREA' || el.tagName === 'INPUT';
}

function currentText(el: Element): string {
  return normalizeWhitespace(isTextControl(el) ? el.value : (el.textContent ?? ''));
}

function isDisabled(el: Element): boolean {
  return (el as HTMLButtonElement).disabled === true || el.getAttribute('aria-disabled') === 'true';
}

/** Set the value so React/Angular controlled inputs see it (bypasses an instance-level value override). */
function setNativeValue(el: HTMLTextAreaElement | HTMLInputElement, value: string): void {
  const win = el.ownerDocument.defaultView;
  const proto = el.tagName === 'TEXTAREA' ? win?.HTMLTextAreaElement.prototype : win?.HTMLInputElement.prototype;
  const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : undefined;
  if (setter) setter.call(el, value);
  else el.value = value;
}

function insertText(el: Element, text: string): void {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  (el as HTMLElement).focus?.();
  if (isTextControl(el)) {
    setNativeValue(el, text);
    const InputEv = win?.InputEvent ?? win?.Event;
    el.dispatchEvent(InputEv ? new InputEv('input', { bubbles: true, data: text, inputType: 'insertText' } as InputEventInit) : new Event('input', { bubbles: true }));
    el.dispatchEvent(new (win?.Event ?? Event)('change', { bubbles: true }));
    return;
  }
  // contenteditable: execCommand goes through the editor's own beforeinput/input handling.
  let inserted: boolean;
  try {
    const sel = win?.getSelection?.();
    if (sel) {
      const range = doc.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    inserted = typeof doc.execCommand === 'function' && doc.execCommand('insertText', false, text);
  } catch {
    inserted = false;
  }
  if (!inserted || currentText(el) !== normalizeWhitespace(text)) {
    el.textContent = text;
    const InputEv = win?.InputEvent ?? win?.Event ?? Event;
    el.dispatchEvent(new InputEv('input', { bubbles: true, data: text, inputType: 'insertText' } as InputEventInit));
  }
}

function pressEnter(el: Element): void {
  const KE = el.ownerDocument.defaultView?.KeyboardEvent ?? KeyboardEvent;
  const init: KeyboardEventInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true } as KeyboardEventInit;
  for (const type of ['keydown', 'keypress', 'keyup']) el.dispatchEvent(new KE(type, init));
}

function ownCount(spec: PostSpec, ctx: PostContext, text: string): number {
  let r: InspectResult;
  try {
    r = spec.inspect(ctx.doc, ctx.location);
  } catch {
    return 0;
  }
  return r.messages.filter((m) => m.isSelf && normalizeWhitespace(m.text) === text).length;
}

async function waitFor(pred: () => boolean, timeoutMs: number, pollMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (pred()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(pollMs);
  }
}

export async function postChatWith(spec: PostSpec, ctx: PostContext, rawText: string, opts: PostOptions = {}): Promise<PostChatResult> {
  const confirmTimeoutMs = opts.confirmTimeoutMs ?? 5000;
  const enableTimeoutMs = opts.enableTimeoutMs ?? 1500;
  const pollMs = opts.pollMs ?? 100;

  const text = toPlainChatText(rawText);
  if (!text) return fail('empty_text', 'Nothing to post');
  if (text.length > POST_TEXT_MAX) return fail('text_too_long', `Answer is ${text.length} chars (max ${POST_TEXT_MAX})`);

  const panel = spec.findPanel(ctx.doc);
  if (!panel) return fail('no_chat_input', 'The chat panel is closed — open it in the meeting tab');
  const input = queryFirst(panel, spec.inputSelectors);
  if (!input) return fail('no_chat_input', 'Chat panel is open but its message box was not recognised');
  if (currentText(input)) return fail('chat_input_busy', 'The chat box already contains text — not overwriting it');

  const before = ownCount(spec, ctx, text);
  insertText(input, text);
  if (currentText(input) !== text) return fail('input_rejected', 'The chat box did not accept the text');

  const button = queryFirst(panel, spec.sendSelectors);
  let via: 'button' | 'enter' = 'enter';
  if (button && (await waitFor(() => !isDisabled(button), enableTimeoutMs, pollMs))) {
    (button as HTMLElement).click();
    via = 'button';
  } else {
    pressEnter(input);
  }

  const confirmed = await waitFor(() => ownCount(spec, ctx, text) > before, confirmTimeoutMs, pollMs);
  if (confirmed) return { ok: true, error: null, detail: `Posted via ${via === 'button' ? 'send button' : 'Enter'}`, dispatched: true };
  if (via === 'enter' && currentText(input) === text) {
    // Enter did nothing visible (text still in the box): there was no usable send control.
    return fail(
      'send_button_missing',
      button ? 'Send button stayed disabled and Enter did not send' : 'No send button found and Enter did not send',
      true,
    );
  }
  return fail('not_confirmed', `Sent via ${via === 'button' ? 'send button' : 'Enter'} but the message did not appear in the chat within ${Math.round(confirmTimeoutMs / 1000)} s`, true);
}
