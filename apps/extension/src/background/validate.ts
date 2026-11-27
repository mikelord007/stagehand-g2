import { ContentMessage, PopupCommand } from '../messages.js';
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
  | { ok: false; reason: string; /** tell a stale content script to stop */ stop?: boolean };

/**
 * Decide whether a runtime message may be processed.
 *
 * - Must come from this extension (`sender.id === chrome.runtime.id`).
 * - Popup commands only from extension pages (`sender.url` under chrome-extension://<id>/).
 * - Content messages only from the tab of the active capture, carrying its captureId.
 */
export function validateRuntimeMessage(raw: unknown, sender: SenderLike, ctx: ValidationContext): Validated {
  if (!sender || sender.id !== ctx.extensionId) return { ok: false, reason: 'foreign_sender' };
  const extOrigin = `chrome-extension://${ctx.extensionId}/`;

  if (typeof sender.url === 'string' && sender.url.startsWith(extOrigin)) {
    const p = PopupCommand.safeParse(raw);
    return p.success ? { ok: true, kind: 'popup', command: p.data } : { ok: false, reason: 'invalid_command' };
  }

  if (!sender.tab || typeof sender.tab.id !== 'number') return { ok: false, reason: 'unknown_sender' };
  const p = ContentMessage.safeParse(raw);
  if (!p.success) return { ok: false, reason: 'invalid_payload' };
  const cap = ctx.capture;
  if (!cap) return { ok: false, reason: 'no_active_capture', stop: true };
  if (sender.tab.id !== cap.tabId) return { ok: false, reason: 'wrong_tab', stop: true };
  if (p.data.captureId !== cap.captureId) return { ok: false, reason: 'wrong_capture', stop: true };
  return { ok: true, kind: 'content', message: p.data, frameId: sender.frameId ?? 0 };
}

/** Origins the extension may capture from (must mirror manifest host_permissions). */
export const MEETING_URL_PATTERNS = ['https://meet.google.com/*', 'https://app.zoom.us/*', 'https://*.zoom.us/*'];

export function platformForUrl(url: string | undefined): 'meet' | 'zoom' | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  if (u.hostname === 'meet.google.com') return 'meet';
  if (u.hostname === 'zoom.us' || u.hostname.endsWith('.zoom.us')) return 'zoom';
  return null;
}

/**
 * Validate and normalise a Stagehand server base URL.
 * https is required, except plain http for localhost / 127.0.0.1 (local development).
 * Returns the base URL without trailing slash plus the permission pattern to request.
 */
export function normalizeServerUrl(input: string): { baseUrl: string; originPattern: string } | { error: string } {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return { error: 'Enter a full URL, e.g. https://stagehand.example.com' };
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    return { error: 'The server URL must use https:// (http:// is allowed only for localhost)' };
  }
  if (u.username || u.password) return { error: 'The server URL must not contain credentials' };
  const path = u.pathname.replace(/\/+$/, '');
  return {
    baseUrl: `${u.protocol}//${u.host}${path}`,
    // Chrome match patterns: no port → matches any port on that host.
    originPattern: `${u.protocol}//${u.hostname}/*`,
  };
}
