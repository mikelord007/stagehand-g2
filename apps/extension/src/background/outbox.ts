import type { CaptureState } from '@stagehand/shared';
import type { FrameHealth, PostedRecord } from './state.js';

/** Long-poll window asked of the server (contract: 0..25000 ms). */
export const OUTBOX_WAIT_MS = 25_000;
/** Client-side timeout for the long-poll request (server wait + slack). */
export const OUTBOX_REQUEST_TIMEOUT_MS = OUTBOX_WAIT_MS + 10_000;
/** If the server answers an empty poll faster than this, pause before polling again (no hot loop). */
export const OUTBOX_MIN_INTERVAL_MS = 1000;
/** How long to wait for the content script's post_chat reply. */
export const POST_REPLY_TIMEOUT_MS = 10_000;
/** Idempotency history size (outbox item ids). */
export const POSTED_IDS_MAX = 200;

/** Insert/replace a record for `rec.id`, keep the newest {@link POSTED_IDS_MAX}. */
export function rememberPosted(list: PostedRecord[], rec: PostedRecord, max = POSTED_IDS_MAX): PostedRecord[] {
  const out = list.filter((r) => r.id !== rec.id);
  out.push(rec);
  return out.length > max ? out.slice(out.length - max) : out;
}

export function forgetPosted(list: PostedRecord[], id: string): PostedRecord[] {
  return list.filter((r) => r.id !== id);
}

const FRAME_PRIORITY: Record<CaptureState, number> = {
  capturing: 5,
  unsupported_layout: 4,
  no_chat_panel: 3,
  not_in_meeting: 2,
  meeting_ended: 1,
  stopped: 0,
};

/**
 * The frame of the captured tab that should receive post_chat: the fresh frame with the best
 * capture state (the one showing the chat), most recent report first. Null if no frame reported
 * recently (content script not running).
 */
export function pickPostFrame(frames: Record<string, FrameHealth>, now: number, staleMs: number): number | null {
  let best: { id: number; f: FrameHealth } | null = null;
  for (const [key, f] of Object.entries(frames)) {
    const id = Number(key);
    if (!Number.isInteger(id) || now - f.at > staleMs) continue;
    if (
      !best ||
      FRAME_PRIORITY[f.state] > FRAME_PRIORITY[best.f.state] ||
      (FRAME_PRIORITY[f.state] === FRAME_PRIORITY[best.f.state] && f.at > best.f.at)
    ) {
      best = { id, f };
    }
  }
  return best ? best.id : null;
}
