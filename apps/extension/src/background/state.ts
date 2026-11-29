import { z } from 'zod';
import { CaptureState, IngestMessage } from '@stagehand/shared';
import { CapturePlatform } from '../messages.js';
import type { KV } from './storage.js';

/** Persisted worker state. Each key is parsed defensively; corrupt values fall back to defaults. */

export const Pairing = z.object({
  serverUrl: z.string(),
  token: z.string(),
  clientId: z.string(),
  workshopId: z.string(),
  workshopTitle: z.string(),
  expiresAt: z.number().nullable().default(null),
  pairedAt: z.number(),
  invalid: z.boolean().default(false),
  invalidReason: z.string().nullable().default(null),
});
export type Pairing = z.infer<typeof Pairing>;

export const ActiveCapture = z.object({
  captureId: z.string(),
  tabId: z.number().int(),
  platform: CapturePlatform,
  startedAt: z.number(),
  includeExisting: z.boolean().default(false),
  workshopId: z.string(),
});
export type ActiveCapture = z.infer<typeof ActiveCapture>;

export const FrameHealth = z.object({
  state: CaptureState,
  detail: z.string(),
  at: z.number(),
});
export type FrameHealth = z.infer<typeof FrameHealth>;

export const Stats = z.object({
  captureId: z.string().nullable().default(null),
  platform: CapturePlatform.nullable().default(null),
  state: CaptureState.default('stopped'),
  detail: z.string().default(''),
  lastMessageObservedAt: z.number().nullable().default(null),
  messagesSent: z.number().default(0),
  duplicates: z.number().default(0),
  rejected: z.number().default(0),
  droppedCount: z.number().default(0),
  skippedPrivate: z.number().default(0),
  skippedAmbiguous: z.number().default(0),
  skippedSelf: z.number().default(0),
  /** Latest health per frame (key = frameId); aggregated into `state`. */
  frames: z.record(z.string(), FrameHealth).default({}),
  endedReason: z.string().nullable().default(null),
});
export type Stats = z.infer<typeof Stats>;

export const QueueEntry = z.object({
  workshopId: z.string(),
  captureId: z.string(),
  enqueuedAt: z.number(),
  msg: IngestMessage,
});
export type QueueEntry = z.infer<typeof QueueEntry>;

export const DeliveryResult = z.object({
  at: z.number(),
  ok: z.boolean(),
  status: z.number().nullable(),
  message: z.string(),
});
export type DeliveryResult = z.infer<typeof DeliveryResult>;

export const Delivery = z.object({
  attempt: z.number().int().default(0),
  nextAttemptAt: z.number().default(0),
  batchLimit: z.number().int().min(1).max(100).default(100),
  lastResult: DeliveryResult.nullable().default(null),
  serverSession: z.enum(['unknown', 'active', 'no_active_session']).default('unknown'),
  sessionId: z.string().nullable().default(null),
});
export type Delivery = z.infer<typeof Delivery>;

export const Backend = z.object({
  reachable: z.boolean().nullable().default(null),
  checkedAt: z.number().nullable().default(null),
  error: z.string().nullable().default(null),
  lastHeartbeatAt: z.number().default(0),
});
export type Backend = z.infer<typeof Backend>;

/** Outbox (teacher-approved answers posted into the meeting chat): polling backoff + popup counters. */
export const OutboxState = z.object({
  attempt: z.number().int().default(0),
  nextAttemptAt: z.number().default(0),
  posted: z.number().int().default(0),
  failed: z.number().int().default(0),
  lastError: z.string().nullable().default(null),
  lastResultAt: z.number().nullable().default(null),
});
export type OutboxState = z.infer<typeof OutboxState>;

/**
 * Idempotency record per outbox item id (bounded, newest last).
 * - `posting`: handed to the page; the worker may have died before the reply.
 * - `posted`: confirmed in the chat.
 * - `unconfirmed`: send was dispatched but not confirmed (may be in the chat).
 * Any record means: never type this item again. Items that failed before anything was sent
 * (e.g. chat panel closed) are not recorded, so a re-leased item can still be posted later.
 */
export const PostedRecord = z.object({
  id: z.string(),
  outcome: z.enum(['posting', 'posted', 'unconfirmed']),
  at: z.number(),
  error: z.string().nullable().default(null),
});
export type PostedRecord = z.infer<typeof PostedRecord>;

export const SCHEMAS = {
  pairing: Pairing.nullable(),
  capture: ActiveCapture.nullable(),
  stats: Stats,
  queue: z.array(QueueEntry),
  sentKeys: z.array(z.string()),
  delivery: Delivery,
  backend: Backend,
  outbox: OutboxState,
  postedIds: z.array(PostedRecord),
} as const;

export type StateKey = keyof typeof SCHEMAS;
export type StateShape = { [K in StateKey]: z.infer<(typeof SCHEMAS)[K]> };

const DEFAULTS: { [K in StateKey]: () => StateShape[K] } = {
  pairing: () => null,
  capture: () => null,
  stats: () => Stats.parse({}),
  queue: () => [],
  sentKeys: () => [],
  delivery: () => Delivery.parse({}),
  backend: () => Backend.parse({}),
  outbox: () => OutboxState.parse({}),
  postedIds: () => [],
};

export const STORAGE_PREFIX = 'stagehand.';

export async function load<K extends StateKey>(kv: KV, keys: readonly K[]): Promise<Pick<StateShape, K>> {
  const raw = await kv.get(keys.map((k) => STORAGE_PREFIX + k));
  const out = {} as Pick<StateShape, K>;
  for (const k of keys) {
    const v = raw[STORAGE_PREFIX + k];
    const parsed = v === undefined ? null : SCHEMAS[k].safeParse(v);
    out[k] = (parsed?.success ? parsed.data : DEFAULTS[k]()) as StateShape[K];
  }
  return out;
}

export async function save(kv: KV, values: Partial<StateShape>): Promise<void> {
  const items: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) items[STORAGE_PREFIX + k] = v;
  await kv.set(items);
}

export function freshStats(): Stats {
  return DEFAULTS.stats();
}
