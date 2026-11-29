import { ContentMessage, PopupCommand, PromptCommand } from '../messages.js';
import { platformForUrl as platformOf } from '../urls.js';
import type { ActiveCapture } from './state.js';

/** Subset of chrome.runtime.MessageSender we rely on (keeps this module chrome-free). */
export interface SenderLike {
  id?: string;
  url?: string;
  tab?: { id?: number };
  frameId?: number;
}

export interface ValidationContext {
  extensionId: string;
  capture: ActiveCapture | null;
}

export type Validated =
  | { ok: true; kind: 'popup'; command: PopupCommand }
  | { ok: true; kind: 'content'; message: ContentMessage; frameId: number }
  | { ok: true; kind: 'prompt'; command: PromptCommand; tabId: number }
  | { ok: false; reason: string; /** tell a stale content script to stop */ stop?: boolean };

/**
 * Decide whether a runtime message may be processed.
 *
 * - Must come from this extension (`sender.id === chrome.runtime.id`).
 * - Popup commands only from extension pages (`sender.url` under chrome-extension://<id>/).
 * - Content messages only from the tab of the active capture, carrying its captureId.
 * - Join-prompt commands only from the top frame of a meeting tab (Meet / Zoom origin); they carry no data.
 */
export function validateRuntimeMessage(raw: unknown, sender: SenderLike, ctx: ValidationContext): Validated {
  if (!sender || sender.id !== ctx.extensionId) return { ok: false, reason: 'foreign_sender' };
  const extOrigin = `chrome-extension://${ctx.extensionId}/`;

  if (typeof sender.url === 'string' && sender.url.startsWith(extOrigin)) {
    const p = PopupCommand.safeParse(raw);
    return p.success ? { ok: true, kind: 'popup', command: p.data } : { ok: false, reason: 'invalid_command' };
  }

  if (!sender.tab || typeof sender.tab.id !== 'number') return { ok: false, reason: 'unknown_sender' };
  const prompt = PromptCommand.safeParse(raw);
  if (prompt.success) {
    if ((sender.frameId ?? 0) !== 0 || !platformOf(sender.url)) return { ok: false, reason: 'not_a_meeting_tab' };
    return { ok: true, kind: 'prompt', command: prompt.data, tabId: sender.tab.id };
  }
  const p = ContentMessage.safeParse(raw);
  if (!p.success) return { ok: false, reason: 'invalid_payload' };
  const cap = ctx.capture;
  if (!cap) return { ok: false, reason: 'no_active_capture', stop: true };
  if (sender.tab.id !== cap.tabId) return { ok: false, reason: 'wrong_tab', stop: true };
  if (p.data.captureId !== cap.captureId) return { ok: false, reason: 'wrong_capture', stop: true };
  return { ok: true, kind: 'content', message: p.data, frameId: sender.frameId ?? 0 };
}

export { MEETING_URL_PATTERNS, normalizeServerUrl, platformForUrl } from '../urls.js';
