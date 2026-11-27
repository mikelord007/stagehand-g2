/**
 * Zod-free protocol pieces used by the content script (kept tiny: it is injected into
 * every frame of the meeting tab). The service worker validates everything with the zod
 * schemas in messages.ts; these hand-written checks cover the two inbound shapes the
 * content script accepts.
 */

/** Global (isolated-world) property the worker sets right before injecting content.js. */
export const CONTENT_CONFIG_KEY = '__stagehandCaptureConfig';
/** Idempotency guard: a window symbol (isolated world) holding the running controller. */
export const CONTENT_GUARD: unique symbol = Symbol.for('stagehand.capture.controller');

/** Mirrors LIMITS in @stagehand/shared (not imported to keep zod out of the content bundle). */
export const TEXT_MAX = 2000;
export const AUTHOR_MAX = 120;

export interface ContentConfig {
  captureId: string;
  includeExisting: boolean;
}

export interface StopContentMsg {
  type: 'stagehand_stop';
  captureId: string;
}

const isCaptureId = (v: unknown): v is string => typeof v === 'string' && v.length >= 8 && v.length <= 64;

export function parseContentConfig(v: unknown): ContentConfig | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (!isCaptureId(o.captureId) || typeof o.includeExisting !== 'boolean') return null;
  return { captureId: o.captureId, includeExisting: o.includeExisting };
}

export function isStopMessage(v: unknown): v is StopContentMsg {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return o.type === 'stagehand_stop' && isCaptureId(o.captureId);
}
