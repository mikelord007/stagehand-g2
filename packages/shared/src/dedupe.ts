import { fnv1a, normalizeWhitespace } from './text.js';

/**
 * Stable message keys.
 *
 * - If the platform exposes a native message id we use it (`n:` keys).
 * - Otherwise we build a structural fingerprint from author + visible timestamp
 *   label + text, plus the occurrence index of that exact tuple in DOM order.
 *   This keeps *genuine* repeats distinct ("+1" sent twice by the same person
 *   in the same minute → occurrence 0 and 1) while re-observing the same DOM
 *   (rerenders, rescans, retries) yields the same keys.
 *
 * Limitation (documented): if the platform virtualises/unmounts older messages,
 * occurrence indices for identical tuples can shift. We only ever count
 * occurrences among messages that share author, timestamp label AND text, so
 * the blast radius is limited to exact duplicates within the same minute.
 */
export interface KeyInput {
  nativeId: string | null;
  authorKey: string;
  timeLabel: string | null;
  text: string;
}

export function computeSourceKeys(platform: string, items: KeyInput[]): string[] {
  const occurrences = new Map<string, number>();
  return items.map((it) => {
    if (it.nativeId) return `n:${platform}:${it.nativeId}`;
    const tuple = `${it.authorKey}\u0001${it.timeLabel ?? ''}\u0001${normalizeWhitespace(it.text)}`;
    const n = occurrences.get(tuple) ?? 0;
    occurrences.set(tuple, n + 1);
    return `f:${platform}:${fnv1a(tuple)}:${fnv1a(tuple.split('').reverse().join(''))}:${n}`;
  });
}

/** Bounded insertion-ordered set (LRU-ish) for client-side dedupe. */
export class BoundedSet {
  private readonly items = new Map<string, true>();
  constructor(private readonly max: number, initial: Iterable<string> = []) {
    for (const k of initial) this.add(k);
  }
  has(k: string): boolean {
    return this.items.has(k);
  }
  add(k: string): void {
    if (this.items.has(k)) this.items.delete(k);
    this.items.set(k, true);
    while (this.items.size > this.max) {
      const first = this.items.keys().next().value as string;
      this.items.delete(first);
    }
  }
  get size(): number {
    return this.items.size;
  }
  toArray(): string[] {
    return [...this.items.keys()];
  }
}
