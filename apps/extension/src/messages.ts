import { z } from 'zod';
import { CaptureState, IngestMessage } from '@stagehand/shared';

/**
 * Runtime message protocol between content script ⇄ service worker ⇄ popup.
 * Every message crossing a boundary is validated with these schemas.
 * The pairing token is NEVER part of any message to a content script or page.
 */

export const CapturePlatform = z.enum(['meet', 'zoom']);
export type CapturePlatform = z.infer<typeof CapturePlatform>;

const CaptureId = z.string().min(8).max(64);
const Count = z.number().int().min(0).max(1_000_000);

/** A message as forwarded by the content script: only `everyone` scope ever leaves the page. */
export const CapturedMessage = IngestMessage.extend({ scope: z.literal('everyone') });
export type CapturedMessage = z.infer<typeof CapturedMessage>;

/* ----------------------------------------------------- content → worker */

export const CaptureBatchMsg = z.object({
  type: z.literal('capture_batch'),
  captureId: CaptureId,
  messages: z.array(CapturedMessage).min(1).max(200),
});

export const CaptureHealthMsg = z.object({
  type: z.literal('capture_health'),
  captureId: CaptureId,
  platform: CapturePlatform,
  state: CaptureState,
  detail: z.string().max(200),
  lastMessageObservedAt: z.number().nullable(),
  /** Increments since the previous health report from this frame. */
  skippedPrivateDelta: Count,
  skippedAmbiguousDelta: Count,
  skippedSelfDelta: Count,
});
export type CaptureHealthMsg = z.infer<typeof CaptureHealthMsg>;

export const CaptureEndedMsg = z.object({
  type: z.literal('capture_ended'),
  captureId: CaptureId,
  reason: z.string().max(200),
});

export const ContentMessage = z.discriminatedUnion('type', [CaptureBatchMsg, CaptureHealthMsg, CaptureEndedMsg]);
export type ContentMessage = z.infer<typeof ContentMessage>;

/* ------------------------------------------------------- popup → worker */

export const PopupCommand = z.discriminatedUnion('type', [
  z.object({ type: z.literal('get_state') }),
  z.object({
    type: z.literal('start_capture'),
    tabId: z.number().int().min(0),
    includeExisting: z.boolean().default(false),
  }),
  z.object({ type: z.literal('stop_capture') }),
  z.object({
    type: z.literal('pair'),
    serverUrl: z.string().trim().min(1).max(300),
    code: z.string().trim().min(6).max(40),
  }),
  z.object({ type: z.literal('unpair') }),
]);
export type PopupCommand = z.infer<typeof PopupCommand>;

/* ----------------------------------------------------- worker → content */

/** Config handed to the content script at injection time (no secrets). */
export const ContentConfig = z.object({
  captureId: CaptureId,
  includeExisting: z.boolean(),
});
export type ContentConfig = z.infer<typeof ContentConfig>;

export const StopContentMsg = z.object({
  type: z.literal('stagehand_stop'),
  captureId: CaptureId,
});
export type StopContentMsg = z.infer<typeof StopContentMsg>;

/** Global (isolated-world) property names used by the injected scripts. */
export const CONTENT_CONFIG_KEY = '__stagehandCaptureConfig';
/** Idempotency guard: a window symbol (isolated world) holding the running controller. */
export const CONTENT_GUARD: unique symbol = Symbol.for('stagehand.capture.controller');
