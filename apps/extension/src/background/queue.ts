import { BoundedSet } from '@stagehand/shared';
import type { QueueEntry } from './state.js';

/** Pure queue operations for the persisted outbound buffer. */

export const QUEUE_MAX = 500;
export const SENT_KEYS_MAX = 5000;
export const BATCH_MAX = 100;

export interface EnqueueResult {
  queue: QueueEntry[];
  added: number;
  /** Already queued or already delivered (client-side dedupe). */
  duplicates: number;
  /** Oldest entries evicted because the queue was full. */
  dropped: number;
}

export function enqueue(
  queue: readonly QueueEntry[],
  sentKeys: readonly string[],
  incoming: readonly QueueEntry[],
  max = QUEUE_MAX,
): EnqueueResult {
  const sent = new Set(sentKeys);
  const queued = new Set(queue.map((e) => e.msg.sourceKey));
  const next = queue.slice();
  let added = 0;
  let duplicates = 0;
  for (const e of incoming) {
    const k = e.msg.sourceKey;
    if (sent.has(k) || queued.has(k)) {
      duplicates++;
      continue;
    }
    queued.add(k);
    next.push(e);
    added++;
  }
  const dropped = Math.max(0, next.length - max);
  return { queue: dropped ? next.slice(dropped) : next, added, duplicates, dropped };
}

export interface BatchSelection {
  /** Leading entries for one captureId, ≤ limit. */
  batch: QueueEntry[];
  /** Entries captured under a different pairing than the current one — to be discarded. */
  mismatched: QueueEntry[];
  /** Queue with mismatched entries removed (batch still included). */
  queue: QueueEntry[];
}

/**
 * Entries are not tied to a workshop: the server routes them to the owner's active workshop.
 * Only entries from another pairing (`clientId`) are discarded; legacy entries (null) are kept.
 */
export function selectBatch(queue: readonly QueueEntry[], clientId: string, limit = BATCH_MAX): BatchSelection {
  const mismatched: QueueEntry[] = [];
  const kept: QueueEntry[] = [];
  for (const e of queue) (e.clientId === null || e.clientId === clientId ? kept : mismatched).push(e);
  const batch: QueueEntry[] = [];
  const first = kept[0];
  if (first) {
    for (const e of kept) {
      if (e.captureId !== first.captureId || batch.length >= Math.min(limit, BATCH_MAX)) break;
      batch.push(e);
    }
  }
  return { batch, mismatched, queue: kept };
}

export function removeKeys(queue: readonly QueueEntry[], keys: ReadonlySet<string>): QueueEntry[] {
  return queue.filter((e) => !keys.has(e.msg.sourceKey));
}

export function rememberSent(sentKeys: readonly string[], keys: Iterable<string>, max = SENT_KEYS_MAX): string[] {
  const set = new BoundedSet(max, sentKeys);
  for (const k of keys) set.add(k);
  return set.toArray();
}
