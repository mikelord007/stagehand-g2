import { IngestBatchResponse, PairResponse, randomId, type CaptureState, type HeartbeatRequest } from '@stagehand/shared';
import type { ContentConfig, ContentMessage, PopupCommand } from '../messages.js';
import { backoffDelay, NO_SESSION_MAX_MS } from './backoff.js';
import { requestJson, type FetchLike, type HttpResult } from './http.js';
import { BATCH_MAX, enqueue, QUEUE_MAX, rememberSent, removeKeys, selectBatch } from './queue.js';
import {
  freshStats,
  load,
  save,
  type ActiveCapture,
  type Backend,
  type Delivery,
  type FrameHealth,
  type Pairing,
  type QueueEntry,
  type Stats,
  STORAGE_PREFIX,
} from './state.js';
import type { KV } from './storage.js';
import { normalizeServerUrl, platformForUrl, validateRuntimeMessage, type SenderLike } from './validate.js';

/**
 * Service-worker logic, chrome-free so it can be unit tested.
 *
 * Termination-tolerant by construction: every handler loads what it needs from storage,
 * mutates, and saves before returning. The only in-memory state is a promise chain used to
 * serialise read-modify-write cycles and a "flush in progress" flag; losing either when
 * the worker is killed is harmless (the alarm restarts delivery; the server dedupes).
 */

export interface TabInfo {
  id: number;
  url?: string;
  title?: string;
}

export interface TabsPort {
  get(tabId: number): Promise<TabInfo | null>;
  /** Inject config + content.js into all frames of the tab. */
  inject(tabId: number, config: ContentConfig): Promise<void>;
  /** Ask the content script(s) in the tab to disconnect. Must not throw. */
  sendStop(tabId: number, captureId: string): Promise<void>;
}

export interface BackgroundDeps {
  kv: KV;
  fetch: FetchLike;
  tabs: TabsPort;
  extensionId: string;
  now?: () => number;
  random?: () => number;
  /** Best-effort in-memory wake-up while the worker is alive; alarms are the durable fallback. */
  wake?: (ms: number, fn: () => void) => void;
  newCaptureId?: () => string;
  label?: string;
}

export const HEARTBEAT_MIN_MS = 15_000;
export const FRAME_STALE_MS = 45_000;
const BACKEND_CHECK_MS = 20_000;

export type FlushOutcome = 'idle' | 'not_paired' | 'backoff' | 'retry' | 'no_session' | 'unauthorized' | 'busy';

export interface PublicState {
  pairing: Omit<Pairing, 'token'> | null;
  capture: ActiveCapture | null;
  stats: Omit<Stats, 'frames'>;
  buffered: number;
  queueMax: number;
  delivery: Delivery;
  backend: Omit<Backend, 'lastHeartbeatAt'> & { lastHeartbeatAt: number | null };
}

export type CommandResponse = { ok: true; state: PublicState } | { ok: false; error: string; state?: PublicState };

const STATE_PRIORITY: Record<CaptureState, number> = {
  capturing: 5,
  unsupported_layout: 4,
  no_chat_panel: 3,
  not_in_meeting: 2,
  meeting_ended: 1,
  stopped: 0,
};

/** Combine per-frame health into one capture state (best frame wins; stale frames ignored). */
export function aggregateFrames(frames: Record<string, FrameHealth>, now: number): { state: CaptureState; detail: string } | null {
  let best: FrameHealth | null = null;
  for (const f of Object.values(frames)) {
    if (now - f.at > FRAME_STALE_MS) continue;
    if (!best || STATE_PRIORITY[f.state] > STATE_PRIORITY[best.state]) best = f;
  }
  return best ? { state: best.state, detail: best.detail } : null;
}

export class Background {
  private readonly now: () => number;
  private readonly random: () => number;
  private chain: Promise<unknown> = Promise.resolve();
  private flushing = false;

  constructor(private readonly d: BackgroundDeps) {
    this.now = d.now ?? (() => Date.now());
    this.random = d.random ?? Math.random;
  }

  /** Serialise storage read-modify-write sections. Never call withLock from inside withLock. */
  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /* ============================================================ messages */

  async handleMessage(raw: unknown, sender: SenderLike): Promise<unknown> {
    const { capture } = await load(this.d.kv, ['capture']);
    const v = validateRuntimeMessage(raw, sender, { extensionId: this.d.extensionId, capture });
    if (!v.ok) return { ok: false, error: v.reason, ...(v.stop ? { stop: true } : {}) };
    if (v.kind === 'content') return this.handleContent(v.message, v.frameId);
    return this.handleCommand(v.command);
  }

  private async handleContent(msg: ContentMessage, frameId: number): Promise<{ ok: boolean; stop?: boolean }> {
    switch (msg.type) {
      case 'capture_batch':
        return this.onContentBatch(msg.captureId, msg.messages);
      case 'capture_health':
        return this.onContentHealth(msg, frameId);
      case 'capture_ended':
        await this.stopCapture(`Meeting ended: ${msg.reason}`, { notifyTab: true, finalState: 'meeting_ended', captureId: msg.captureId });
        return { ok: true, stop: true };
    }
  }

  async handleCommand(cmd: PopupCommand): Promise<CommandResponse> {
    switch (cmd.type) {
      case 'get_state':
        void this.maybeCheckBackend();
        return { ok: true, state: await this.getPublicState() };
      case 'start_capture':
        return this.startCapture(cmd.tabId, cmd.includeExisting);
      case 'stop_capture':
        await this.stopCapture('Stopped by you');
        return { ok: true, state: await this.getPublicState() };
      case 'pair':
        return this.pair(cmd.serverUrl, cmd.code);
      case 'unpair':
        await this.unpair();
        return { ok: true, state: await this.getPublicState() };
    }
  }

  /* ============================================================ content */

  async onContentBatch(captureId: string, messages: QueueEntry['msg'][]): Promise<{ ok: boolean; stop?: boolean }> {
    const res = await this.withLock(async () => {
      const s = await load(this.d.kv, ['capture', 'queue', 'sentKeys', 'stats']);
      const cap = s.capture;
      if (!cap || cap.captureId !== captureId) return { ok: false, stop: true };
      const now = this.now();
      const entries: QueueEntry[] = messages.map((msg) => ({ workshopId: cap.workshopId, captureId, enqueuedAt: now, msg }));
      const r = enqueue(s.queue, s.sentKeys, entries, QUEUE_MAX);
      const stats = s.stats;
      stats.droppedCount += r.dropped;
      for (const m of messages) stats.lastMessageObservedAt = Math.max(stats.lastMessageObservedAt ?? 0, m.observedAt);
      await save(this.d.kv, { queue: r.queue, stats });
      return { ok: true };
    });
    if (res.ok) void this.flush();
    return res;
  }

  async onContentHealth(
    msg: Extract<ContentMessage, { type: 'capture_health' }>,
    frameId: number,
  ): Promise<{ ok: boolean; stop?: boolean }> {
    const res = await this.withLock(async () => {
      const s = await load(this.d.kv, ['capture', 'stats']);
      if (!s.capture || s.capture.captureId !== msg.captureId) return { ok: false, stop: true };
      const now = this.now();
      const stats = s.stats;
      stats.frames[String(frameId)] = { state: msg.state, detail: msg.detail, at: now };
      for (const [k, f] of Object.entries(stats.frames)) if (now - f.at > FRAME_STALE_MS * 2) delete stats.frames[k];
      const agg = aggregateFrames(stats.frames, now);
      if (agg) {
        stats.state = agg.state;
        stats.detail = agg.detail;
      }
      stats.platform = msg.platform;
      stats.skippedPrivate += msg.skippedPrivateDelta;
      stats.skippedAmbiguous += msg.skippedAmbiguousDelta;
      stats.skippedSelf += msg.skippedSelfDelta;
      if (msg.lastMessageObservedAt) stats.lastMessageObservedAt = Math.max(stats.lastMessageObservedAt ?? 0, msg.lastMessageObservedAt);
      await save(this.d.kv, { stats });
      return { ok: true };
    });
    if (res.ok) void this.heartbeat();
    return res;
  }

  /* ============================================================ capture lifecycle */

  async startCapture(tabId: number, includeExisting: boolean): Promise<CommandResponse> {
    const tab = await this.d.tabs.get(tabId);
    const platform = platformForUrl(tab?.url);
    const prepared = await this.withLock<{ error: string } | { capture: ActiveCapture }>(async () => {
      const s = await load(this.d.kv, ['pairing']);
      if (!s.pairing) return { error: 'Pair with your Stagehand server first' };
      if (s.pairing.invalid) return { error: 'Pairing is no longer valid — pair again' };
      if (!tab || !platform) return { error: 'That tab is not a Google Meet or Zoom Web App tab' };
      await this.stopCaptureLocked('Replaced by a new capture', { notifyTab: true });
      const capture: ActiveCapture = {
        captureId: this.d.newCaptureId?.() ?? randomId('cap'),
        tabId,
        platform,
        startedAt: this.now(),
        includeExisting,
        workshopId: s.pairing.workshopId,
      };
      const stats: Stats = { ...freshStats(), captureId: capture.captureId, platform, state: 'not_in_meeting', detail: 'Starting capture…' };
      const { delivery } = await load(this.d.kv, ['delivery']);
      // A user action is a good moment to retry immediately.
      delivery.nextAttemptAt = 0;
      await save(this.d.kv, { capture, stats, delivery });
      return { capture };
    });
    if ('error' in prepared) return { ok: false, error: prepared.error, state: await this.getPublicState() };

    try {
      await this.d.tabs.inject(tabId, { captureId: prepared.capture.captureId, includeExisting });
    } catch (e) {
      await this.withLock(async () => {
        const s = await load(this.d.kv, ['capture', 'stats']);
        if (s.capture?.captureId === prepared.capture.captureId) {
          s.stats.state = 'stopped';
          s.stats.detail = `Could not start capture in that tab: ${String((e as Error)?.message ?? e).slice(0, 120)}`;
          await save(this.d.kv, { capture: null, stats: s.stats });
        }
      });
      return { ok: false, error: 'Could not inject into the tab (reload it and try again)', state: await this.getPublicState() };
    }
    void this.heartbeat(true);
    void this.flush();
    return { ok: true, state: await this.getPublicState() };
  }

  async stopCapture(
    reason: string,
    opts: { notifyTab?: boolean; finalState?: CaptureState; captureId?: string } = {},
  ): Promise<void> {
    await this.withLock(() => this.stopCaptureLocked(reason, { ...opts, notifyTab: opts.notifyTab ?? true }));
  }

  /**
   * Stop the active capture. Keeps pairing, queue and sentKeys (pending messages for this
   * workshop are still delivered); clears the capture record and per-frame health.
   */
  private async stopCaptureLocked(
    reason: string,
    opts: { notifyTab?: boolean; finalState?: CaptureState; captureId?: string },
  ): Promise<void> {
    const s = await load(this.d.kv, ['capture', 'stats', 'pairing', 'queue']);
    const cap = s.capture;
    if (!cap) return;
    if (opts.captureId && opts.captureId !== cap.captureId) return;
    if (opts.notifyTab) void this.d.tabs.sendStop(cap.tabId, cap.captureId).catch(() => undefined);
    const stats = s.stats;
    stats.state = opts.finalState ?? 'stopped';
    stats.detail = reason.slice(0, 200);
    stats.endedReason = reason.slice(0, 200);
    stats.frames = {};
    await save(this.d.kv, { capture: null, stats });
    if (s.pairing && !s.pairing.invalid) {
      // Final heartbeat so the dashboard shows the stop promptly (fire-and-forget).
      const body: HeartbeatRequest = this.heartbeatBody(cap, stats, s.queue.length);
      void requestJson(this.d.fetch, `${s.pairing.serverUrl}/api/ingest/heartbeat`, { token: s.pairing.token, body });
    }
  }

  async onTabRemoved(tabId: number): Promise<void> {
    const { capture } = await load(this.d.kv, ['capture']);
    if (capture?.tabId === tabId) await this.stopCapture('The meeting tab was closed', { notifyTab: false, captureId: capture.captureId });
  }

  async onTabUpdated(tabId: number, change: { url?: string; status?: string }, tabUrl?: string): Promise<void> {
    const { capture } = await load(this.d.kv, ['capture']);
    if (!capture || capture.tabId !== tabId) return;
    const url = change.url ?? tabUrl;
    if (change.url !== undefined && platformForUrl(change.url) !== capture.platform) {
      await this.stopCapture('The tab navigated away from the meeting', { notifyTab: true, captureId: capture.captureId });
      return;
    }
    if (change.status === 'complete' && platformForUrl(url) === capture.platform) {
      // Page (re)loaded: the old content script is gone. Re-inject; the guard makes this idempotent.
      try {
        await this.d.tabs.inject(tabId, { captureId: capture.captureId, includeExisting: false });
      } catch {
        /* tab may be mid-navigation; the alarm/next update retries */
      }
    }
  }

  /** Browser restarted: tab ids from the previous run are meaningless. */
  async onBrowserStartup(): Promise<void> {
    await this.stopCapture('Browser restarted — press Start again', { notifyTab: false });
  }

  async onAlarm(): Promise<void> {
    const { capture } = await load(this.d.kv, ['capture']);
    if (capture) {
      const tab = await this.d.tabs.get(capture.tabId);
      if (!tab) {
        await this.stopCapture('The meeting tab is gone', { notifyTab: false, captureId: capture.captureId });
      } else {
        await this.withLock(async () => {
          const s = await load(this.d.kv, ['stats', 'capture']);
          if (s.capture?.captureId !== capture.captureId) return;
          const agg = aggregateFrames(s.stats.frames, this.now());
          if (!agg && this.now() - capture.startedAt > FRAME_STALE_MS) {
            s.stats.state = 'not_in_meeting';
            s.stats.detail = 'No report from the meeting page recently — is the tab still open on the meeting?';
            await save(this.d.kv, { stats: s.stats });
          }
        });
      }
    }
    await this.flush();
    await this.heartbeat();
  }

  /* ============================================================ pairing */

  async pair(serverUrl: string, code: string): Promise<CommandResponse> {
    const norm = normalizeServerUrl(serverUrl);
    if ('error' in norm) return { ok: false, error: norm.error };
    const res = await requestJson(this.d.fetch, `${norm.baseUrl}/api/pair`, {
      body: { code: code.trim(), label: this.d.label ?? 'Stagehand browser extension', kind: 'extension' },
    });
    if (res.kind !== 'ok') {
      const error =
        res.kind === 'network'
          ? `Could not reach the server (${res.message})`
          : res.status === 429
            ? 'Too many pairing attempts — wait a minute and try again'
            : res.status === 400 || res.status === 404 || res.status === 409 || res.status === 401 || res.status === 403
              ? 'Pairing code is invalid, expired, already used, or not an extension code'
              : `Pairing failed: ${res.message}`;
      return { ok: false, error };
    }
    const parsed = PairResponse.safeParse(res.body);
    if (!parsed.success || parsed.data.kind !== 'extension') {
      return { ok: false, error: 'Unexpected response from server (is this a Stagehand server?)' };
    }
    const p = parsed.data;
    await this.withLock(async () => {
      const s = await load(this.d.kv, ['pairing']);
      const sameWorkshop = s.pairing?.workshopId === p.workshopId && s.pairing?.serverUrl === norm.baseUrl;
      if (!sameWorkshop) {
        await this.stopCaptureLocked('Paired to a different workshop', { notifyTab: true });
        await save(this.d.kv, { queue: [], sentKeys: [], delivery: { attempt: 0, nextAttemptAt: 0, batchLimit: BATCH_MAX, lastResult: null, serverSession: 'unknown', sessionId: null } });
      }
      const pairing: Pairing = {
        serverUrl: norm.baseUrl,
        token: p.token,
        clientId: p.clientId,
        workshopId: p.workshopId,
        workshopTitle: p.workshopTitle,
        expiresAt: p.expiresAt,
        pairedAt: this.now(),
        invalid: false,
        invalidReason: null,
      };
      const backend: Backend = { reachable: true, checkedAt: this.now(), error: null, lastHeartbeatAt: 0 };
      await save(this.d.kv, { pairing, backend });
    });
    void this.flush();
    return { ok: true, state: await this.getPublicState() };
  }

  async unpair(): Promise<void> {
    await this.withLock(async () => {
      await this.stopCaptureLocked('Unpaired', { notifyTab: true });
      await this.d.kv.remove(['pairing', 'queue', 'sentKeys', 'delivery', 'backend'].map((k) => STORAGE_PREFIX + k));
    });
  }

  private async invalidatePairingLocked(reason: string): Promise<void> {
    const s = await load(this.d.kv, ['pairing']);
    if (!s.pairing) return;
    s.pairing.invalid = true;
    s.pairing.invalidReason = reason;
    await save(this.d.kv, { pairing: s.pairing });
    await this.stopCaptureLocked(`Pairing rejected by server (${reason}) — pair again`, { notifyTab: true });
  }

  /* ============================================================ delivery */

  /** Deliver queued messages in batches until the queue is empty or delivery must wait. */
  async flush(): Promise<FlushOutcome> {
    if (this.flushing) return 'busy';
    this.flushing = true;
    try {
      for (let i = 0; i < 100; i++) {
        const step = await this.withLock<{ done: FlushOutcome } | { batch: QueueEntry[]; pairing: Pairing }>(async () => {
          const s = await load(this.d.kv, ['pairing', 'queue', 'delivery', 'stats']);
          if (!s.pairing || s.pairing.invalid) return { done: 'not_paired' };
          const now = this.now();
          if (s.delivery.nextAttemptAt > now) return { done: 'backoff' };
          const sel = selectBatch(s.queue, s.pairing.workshopId, s.delivery.batchLimit);
          if (sel.mismatched.length) {
            s.stats.droppedCount += sel.mismatched.length;
            await save(this.d.kv, { queue: sel.queue, stats: s.stats });
          }
          if (sel.batch.length === 0) {
            if (s.delivery.batchLimit !== BATCH_MAX) {
              s.delivery.batchLimit = BATCH_MAX;
              await save(this.d.kv, { delivery: s.delivery });
            }
            return { done: 'idle' };
          }
          return { batch: sel.batch, pairing: s.pairing };
        });
        if ('done' in step) return step.done;
        const body = { captureId: step.batch[0]!.captureId, sentAt: this.now(), messages: step.batch.map((e) => e.msg) };
        const res = await requestJson(this.d.fetch, `${step.pairing.serverUrl}/api/ingest/batch`, { token: step.pairing.token, body });
        const outcome = await this.withLock(() => this.applyBatchResultLocked(step.batch, res));
        if (outcome !== 'continue') {
          if (outcome === 'retry' || outcome === 'no_session') {
            const { delivery } = await load(this.d.kv, ['delivery']);
            this.d.wake?.(Math.max(0, delivery.nextAttemptAt - this.now()), () => void this.flush());
          }
          return outcome;
        }
      }
      return 'idle';
    } finally {
      this.flushing = false;
    }
  }

  private async applyBatchResultLocked(
    batch: QueueEntry[],
    res: HttpResult,
  ): Promise<'continue' | 'retry' | 'no_session' | 'unauthorized'> {
    const s = await load(this.d.kv, ['queue', 'sentKeys', 'delivery', 'stats', 'backend']);
    const now = this.now();
    const keys = new Set(batch.map((e) => e.msg.sourceKey));
    const { delivery, stats, backend } = s;
    const result = (ok: boolean, status: number | null, message: string): void => {
      delivery.lastResult = { at: now, ok, status, message: message.slice(0, 200) };
    };

    if (res.kind === 'ok') {
      const parsed = IngestBatchResponse.safeParse(res.body);
      const accepted = parsed.success ? parsed.data.accepted : batch.length;
      const dups = parsed.success ? parsed.data.duplicates : 0;
      const rejected = parsed.success ? parsed.data.rejected.length : 0;
      stats.messagesSent += accepted;
      stats.duplicates += dups;
      stats.rejected += rejected;
      delivery.attempt = 0;
      delivery.nextAttemptAt = 0;
      delivery.serverSession = 'active';
      delivery.sessionId = parsed.success ? parsed.data.sessionId : delivery.sessionId;
      result(true, res.status, `Delivered ${batch.length} (accepted ${accepted}, duplicates ${dups}, rejected ${rejected})`);
      Object.assign(backend, { reachable: true, checkedAt: now, error: null });
      await save(this.d.kv, {
        queue: removeKeys(s.queue, keys),
        sentKeys: rememberSent(s.sentKeys, keys),
        delivery,
        stats,
        backend,
      });
      return 'continue';
    }

    if (res.kind === 'http') Object.assign(backend, { reachable: true, checkedAt: now, error: null });

    if (res.kind === 'http' && (res.status === 401 || res.status === 403)) {
      result(false, res.status, `Unauthorized (${res.code ?? res.status}) — pairing revoked or expired`);
      await save(this.d.kv, { delivery, backend });
      await this.invalidatePairingLocked(res.code ?? `HTTP ${res.status}`);
      return 'unauthorized';
    }

    if (res.kind === 'http' && res.status === 413) {
      if (batch.length > 1) {
        delivery.batchLimit = Math.max(1, Math.floor(batch.length / 2));
        result(false, 413, `Batch too large — splitting to ${delivery.batchLimit}`);
        await save(this.d.kv, { delivery, backend });
      } else {
        stats.droppedCount += 1;
        result(false, 413, 'A single message was too large for the server and was dropped');
        await save(this.d.kv, { queue: removeKeys(s.queue, keys), delivery, stats, backend });
      }
      return 'continue';
    }

    if (res.kind === 'http' && (res.status === 400 || res.status === 422)) {
      stats.rejected += batch.length;
      result(false, res.status, `Server rejected batch as invalid: ${res.message}`);
      await save(this.d.kv, { queue: removeKeys(s.queue, keys), sentKeys: rememberSent(s.sentKeys, keys), delivery, stats, backend });
      return 'continue';
    }

    delivery.attempt += 1;
    if (res.kind === 'http' && res.status === 409 && res.code === 'no_active_session') {
      delivery.serverSession = 'no_active_session';
      delivery.nextAttemptAt = now + Math.min(NO_SESSION_MAX_MS, backoffDelay(delivery.attempt, this.random));
      result(false, 409, 'No active session in the workshop — buffering until the teacher starts one');
      await save(this.d.kv, { delivery, backend });
      return 'no_session';
    }

    delivery.nextAttemptAt = now + backoffDelay(delivery.attempt, this.random);
    if (res.kind === 'network') {
      Object.assign(backend, { reachable: false, checkedAt: now, error: res.message });
      result(false, null, res.message);
    } else {
      result(false, res.status, `${res.code ?? 'error'}: ${res.message}`);
    }
    await save(this.d.kv, { delivery, backend });
    return 'retry';
  }

  /* ============================================================ heartbeat / health */

  private heartbeatBody(cap: ActiveCapture, stats: Stats, buffered: number): HeartbeatRequest {
    return {
      captureId: cap.captureId,
      sentAt: this.now(),
      platform: cap.platform,
      state: stats.state,
      detail: stats.detail.slice(0, 200),
      lastMessageObservedAt: stats.lastMessageObservedAt,
      bufferedCount: buffered,
      droppedCount: stats.droppedCount,
      skippedPrivate: stats.skippedPrivate,
      skippedAmbiguous: stats.skippedAmbiguous,
    };
  }

  /** Heartbeat at most every {@link HEARTBEAT_MIN_MS} while a capture is active. */
  async heartbeat(force = false): Promise<boolean> {
    const plan = await this.withLock(async () => {
      const s = await load(this.d.kv, ['pairing', 'capture', 'stats', 'backend', 'queue']);
      if (!s.capture || !s.pairing || s.pairing.invalid) return null;
      const now = this.now();
      if (!force && now - s.backend.lastHeartbeatAt < HEARTBEAT_MIN_MS) return null;
      s.backend.lastHeartbeatAt = now;
      await save(this.d.kv, { backend: s.backend });
      return { pairing: s.pairing, body: this.heartbeatBody(s.capture, s.stats, s.queue.length) };
    });
    if (!plan) return false;
    const res = await requestJson(this.d.fetch, `${plan.pairing.serverUrl}/api/ingest/heartbeat`, { token: plan.pairing.token, body: plan.body });
    await this.withLock(async () => {
      const s = await load(this.d.kv, ['backend', 'delivery']);
      const now = this.now();
      if (res.kind === 'network') {
        Object.assign(s.backend, { reachable: false, checkedAt: now, error: res.message });
        await save(this.d.kv, { backend: s.backend });
        return;
      }
      Object.assign(s.backend, { reachable: true, checkedAt: now, error: res.kind === 'ok' ? null : `${res.status} ${res.message}` });
      await save(this.d.kv, { backend: s.backend });
      if (res.kind === 'http' && (res.status === 401 || res.status === 403)) {
        await this.invalidatePairingLocked(res.code ?? `HTTP ${res.status}`);
      } else if (res.kind === 'ok') {
        const sid = (res.body as { sessionId?: unknown } | null)?.sessionId;
        s.delivery.sessionId = typeof sid === 'string' ? sid : null;
        if (typeof sid === 'string' && s.delivery.serverSession === 'no_active_session') {
          // A session now exists: retry buffered messages right away.
          s.delivery.serverSession = 'active';
          s.delivery.nextAttemptAt = 0;
        } else if (sid === null) {
          s.delivery.serverSession = 'no_active_session';
        }
        await save(this.d.kv, { delivery: s.delivery });
      }
    });
    if (res.kind === 'ok') void this.flush();
    return res.kind === 'ok';
  }

  private async maybeCheckBackend(): Promise<void> {
    const s = await load(this.d.kv, ['pairing', 'backend']);
    if (!s.pairing) return;
    if (s.backend.checkedAt && this.now() - s.backend.checkedAt < BACKEND_CHECK_MS) return;
    const res = await requestJson(this.d.fetch, `${s.pairing.serverUrl}/api/health`, { timeoutMs: 5000 });
    await this.withLock(async () => {
      const { backend } = await load(this.d.kv, ['backend']);
      Object.assign(backend, {
        reachable: res.kind === 'ok',
        checkedAt: this.now(),
        error: res.kind === 'ok' ? null : res.kind === 'network' ? res.message : `HTTP ${res.status}`,
      });
      await save(this.d.kv, { backend });
    });
  }

  async getPublicState(): Promise<PublicState> {
    const s = await load(this.d.kv, ['pairing', 'capture', 'stats', 'queue', 'delivery', 'backend']);
    let pairing: PublicState['pairing'] = null;
    if (s.pairing) {
      const { token: _token, ...rest } = s.pairing;
      pairing = rest;
    }
    const { frames, ...stats } = s.stats;
    if (s.capture) {
      const agg = aggregateFrames(frames, this.now());
      if (agg) Object.assign(stats, agg);
    }
    const { lastHeartbeatAt, ...backend } = s.backend;
    return {
      pairing,
      capture: s.capture,
      stats,
      buffered: s.queue.length,
      queueMax: QUEUE_MAX,
      delivery: s.delivery,
      backend: { ...backend, lastHeartbeatAt: lastHeartbeatAt || null },
    };
  }
}
