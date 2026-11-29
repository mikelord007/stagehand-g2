import { BoundedSet, authorKeyFromName, computeSourceKeys, normalizeWhitespace, type CaptureState } from '@stagehand/shared';
import { AUTHOR_MAX, TEXT_MAX } from '../protocol.js';
import { toPlainChatText } from '../adapters/post.js';
import type { Adapter, LocationLike, ParsedMessage } from '../adapters/types.js';
import type { CapturedMessage, ContentMessage } from '../messages.js';

/**
 * Generic, platform-agnostic capture engine running in the content script.
 *
 * - Observes `document.body` (childList/subtree/characterData), throttled to one scan per
 *   `debounceMs`, plus a bounded periodic rescan (`rescanMs`) as a safety net.
 * - Every scan re-queries the chat root from the document (containers may be replaced).
 * - Keys come from `computeSourceKeys` so rerenders/rescans map to the same keys while
 *   genuine repeats stay distinct. Only unseen keys are forwarded.
 * - Self, private and ambiguous messages are never forwarded (counted instead).
 * - Starts from "now": the first time the chat list is readable, everything already
 *   visible is marked seen without sending, unless `includeExisting` is set.
 */

export interface EngineOptions {
  adapter: Adapter;
  captureId: string;
  includeExisting: boolean;
  doc: Document;
  getLocation: () => LocationLike;
  /** Deliver to the service worker. A resolved `{ stop: true }` stops the engine (stale capture). */
  send: (msg: ContentMessage) => Promise<unknown> | void;
  now?: () => number;
  debounceMs?: number;
  rescanMs?: number;
  healthMs?: number;
  /** After being in a meeting, how long "not in meeting" must persist before we call it ended. */
  leaveGraceMs?: number;
  maxSeen?: number;
  onStopped?: () => void;
}

/** How long a posted answer is remembered for the own-post guard. */
export const OWN_POST_TTL_MS = 120_000;

const IN_MEETING: ReadonlySet<CaptureState> = new Set(['capturing', 'no_chat_panel', 'unsupported_layout']);

export class CaptureEngine {
  readonly captureId: string;
  private readonly o: Required<Omit<EngineOptions, 'onStopped'>> & Pick<EngineOptions, 'onStopped'>;
  private readonly seen: BoundedSet;
  private observer: MutationObserver | null = null;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private rescanTimer: ReturnType<typeof setInterval> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private baselineDone = false;
  private wasInMeeting = false;
  private leftSince: number | null = null;

  state: CaptureState = 'not_in_meeting';
  detail = 'starting';
  lastMessageObservedAt: number | null = null;
  /** Lifetime totals (for tests / diagnostics). */
  readonly totals = { sent: 0, skippedPrivate: 0, skippedAmbiguous: 0, skippedSelf: 0 };
  private deltas = { skippedPrivate: 0, skippedAmbiguous: 0, skippedSelf: 0 };
  /** Batches whose delivery to the worker failed; re-posted on the next scan (bounded). */
  private retry: CapturedMessage[] = [];
  /** Answers this extension just posted into the chat; never forwarded, even if not labelled as own. */
  private ownPosts: { text: string; at: number }[] = [];

  constructor(opts: EngineOptions) {
    this.o = {
      now: () => Date.now(),
      debounceMs: 250,
      rescanMs: 5000,
      healthMs: 10_000,
      leaveGraceMs: 8000,
      maxSeen: 2000,
      ...opts,
    };
    this.captureId = opts.captureId;
    this.seen = new BoundedSet(this.o.maxSeen);
  }

  /**
   * Record an answer this extension is about to post. The first unseen chat message with exactly
   * this text (within {@link OWN_POST_TTL_MS}) is treated as our own and not forwarded — a second
   * guard next to the platform's "You"/"Me" label.
   */
  markOwnPost(text: string): void {
    const t = toPlainChatText(text);
    if (!t) return;
    this.ownPosts.push({ text: t, at: this.o.now() });
    if (this.ownPosts.length > 50) this.ownPosts = this.ownPosts.slice(-50);
  }

  private consumeOwnPost(text: string, now: number): boolean {
    this.ownPosts = this.ownPosts.filter((p) => now - p.at <= OWN_POST_TTL_MS);
    const i = this.ownPosts.findIndex((p) => p.text === text);
    if (i < 0) return false;
    this.ownPosts.splice(i, 1);
    return true;
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const body = this.o.doc.body;
    const MO = this.o.doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
    this.observer = new MO(() => this.schedule());
    this.observer.observe(body, { childList: true, subtree: true, characterData: true });
    this.rescanTimer = setInterval(() => this.scanNow(), this.o.rescanMs);
    this.healthTimer = setInterval(() => this.sendHealth(), this.o.healthMs);
    this.scanNow();
    this.sendHealth();
  }

  /** Disconnect observer, clear timers. Idempotent. */
  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.observer?.disconnect();
    this.observer = null;
    if (this.pending) clearTimeout(this.pending);
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.pending = this.rescanTimer = this.healthTimer = null;
    this.o.onStopped?.();
  }

  private schedule(): void {
    if (!this.running || this.pending) return; // throttle: never starve under constant mutations
    this.pending = setTimeout(() => {
      this.pending = null;
      this.scanNow();
    }, this.o.debounceMs);
  }

  /** One inspection pass. Returns the messages forwarded by this pass. */
  scanNow(): CapturedMessage[] {
    if (!this.running) return [];
    const now = this.o.now();
    let r;
    try {
      r = this.o.adapter.inspect(this.o.doc, this.o.getLocation());
    } catch (err) {
      r = { state: 'unsupported_layout' as const, detail: `adapter error: ${String(err).slice(0, 120)}`, messages: [] };
    }
    let state = r.state;
    let detail = r.detail;
    if (IN_MEETING.has(state)) {
      this.wasInMeeting = true;
      this.leftSince = null;
    } else if (state === 'not_in_meeting' && this.wasInMeeting) {
      this.leftSince ??= now;
      if (now - this.leftSince >= this.o.leaveGraceMs) {
        state = 'meeting_ended';
        detail = 'Left the meeting (meeting UI gone)';
      }
    }
    const changed = state !== this.state || detail !== this.detail;
    this.state = state;
    this.detail = detail;

    if (state === 'meeting_ended') {
      this.sendHealth();
      this.post({ type: 'capture_ended', captureId: this.captureId, reason: detail.slice(0, 200) });
      this.stop();
      return [];
    }
    if (changed) this.sendHealth();
    if (state !== 'capturing') return [];

    const msgs = r.messages.filter((m) => normalizeWhitespace(m.text).length > 0); // still-being-edited → ignore
    const keys = computeSourceKeys(
      this.o.adapter.platform,
      msgs.map((m) => ({
        nativeId: m.nativeId,
        authorKey: m.authorId ? `id:${m.authorId}` : authorKeyFromName(m.authorName),
        timeLabel: m.timeLabel,
        text: m.text,
      })),
    );

    if (!this.baselineDone) {
      this.baselineDone = true;
      if (!this.o.includeExisting) {
        for (const k of keys) this.seen.add(k);
        return [];
      }
    }

    const out: CapturedMessage[] = [];
    msgs.forEach((m, i) => {
      const key = keys[i]!;
      if (this.seen.has(key)) return;
      this.seen.add(key);
      const ownPost = this.consumeOwnPost(toPlainChatText(m.text), now);
      if (m.isSelf || ownPost) return this.count('skippedSelf');
      if (m.scope === 'private') return this.count('skippedPrivate');
      if (m.scope !== 'everyone') return this.count('skippedAmbiguous');
      out.push(this.toCaptured(key, m, now));
    });
    if (out.length) {
      this.lastMessageObservedAt = now;
      this.totals.sent += out.length;
    }
    const toSend = this.retry.concat(out);
    this.retry = [];
    for (let i = 0; i < toSend.length; i += 200) {
      const chunk = toSend.slice(i, i + 200);
      this.post({ type: 'capture_batch', captureId: this.captureId, messages: chunk }, () => {
        this.retry = this.retry.concat(chunk).slice(-500);
      });
    }
    return out;
  }

  private count(k: keyof CaptureEngine['deltas']): void {
    this.deltas[k]++;
    this.totals[k]++;
  }

  private toCaptured(sourceKey: string, m: ParsedMessage, now: number): CapturedMessage {
    return {
      sourceKey,
      nativeId: m.nativeId,
      platform: this.o.adapter.platform,
      originalTimestamp: m.timeLabel,
      observedAt: now,
      authorName: m.authorName.slice(0, AUTHOR_MAX),
      authorId: m.authorId,
      identityQuality: m.identityQuality,
      text: normalizeWhitespace(m.text).slice(0, TEXT_MAX),
      scope: 'everyone',
    };
  }

  sendHealth(): void {
    if (!this.running && this.state !== 'meeting_ended') return;
    const d = this.deltas;
    this.deltas = { skippedPrivate: 0, skippedAmbiguous: 0, skippedSelf: 0 };
    this.post({
      type: 'capture_health',
      captureId: this.captureId,
      platform: this.o.adapter.platform,
      state: this.state,
      detail: this.detail.slice(0, 200),
      lastMessageObservedAt: this.lastMessageObservedAt,
      skippedPrivateDelta: d.skippedPrivate,
      skippedAmbiguousDelta: d.skippedAmbiguous,
      skippedSelfDelta: d.skippedSelf,
    });
  }

  private post(msg: ContentMessage, onFail?: () => void): void {
    try {
      const p = this.o.send(msg);
      if (p && typeof (p as Promise<unknown>).then === 'function') {
        (p as Promise<unknown>).then(
          (res) => {
            if (res && typeof res === 'object' && (res as { stop?: unknown }).stop === true) this.stop();
          },
          () => {
            // Worker failed to receive (e.g. restarting): retry on the next scan.
            onFail?.();
          },
        );
      }
    } catch {
      // "Extension context invalidated" (extension reloaded/removed): stop quietly.
      this.stop();
    }
  }
}
