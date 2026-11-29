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

/* ------------------------------------------- join prompt (meeting tab) → worker */

/** Sent by the always-on prompt script in a meeting tab. Carries nothing: the worker uses the sender's tab. */
export const PromptCommand = z.discriminatedUnion('type', [z.object({ type: z.literal('prompt_state') }), z.object({ type: z.literal('prompt_start') })]);
export type PromptCommand = z.infer<typeof PromptCommand>;

/* ----------------------------------------------------- worker → content */

// Worker → content shapes are defined zod-free in protocol.ts (the content bundle must stay small).
export {
  CONTENT_CONFIG_KEY,
  CONTENT_GUARD,
  POST_TEXT_MAX,
  type ContentConfig,
  type PostChatMsg,
  type PostChatResult,
  type StopContentMsg,
} from './protocol.js';

/** Validates the content script's reply to a post_chat request (the worker trusts nothing). */
export const PostChatResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().max(64).nullable(),
  detail: z.string().max(200).catch(''),
  dispatched: z.boolean(),
});
