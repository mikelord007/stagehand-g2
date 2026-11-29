import {
  HeartbeatResponse,
  IngestBatchResponse,
  OutboxItem,
  PairResponse,
  randomId,
  type CaptureState,
  type HeartbeatRequest,
  type OutboxResultRequest,
} from '@stagehand/shared';
import {
  POST_TEXT_MAX,
  PostChatResultSchema,
  type ContentConfig,
  type ContentMessage,
  type PopupCommand,
  type PostChatMsg,
  type PostChatResult,
} from '../messages.js';
import { backoffDelay, NO_SESSION_MAX_MS } from './backoff.js';
import { requestJson, type FetchLike, type HttpResult } from './http.js';
import {
  forgetPosted,
  OUTBOX_MIN_INTERVAL_MS,
  OUTBOX_REQUEST_TIMEOUT_MS,
  OUTBOX_WAIT_MS,
  pickPostFrame,
  POST_REPLY_TIMEOUT_MS,
  rememberPosted,
} from './outbox.js';
import { BATCH_MAX, enqueue, QUEUE_MAX, rememberSent, removeKeys, selectBatch } from './queue.js';
import {
  freshStats,
  load,
  save,
  type ActiveCapture,
  type Backend,
  type CurrentWorkshop,
  type Delivery,
  type FrameHealth,
  type OutboxState,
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
  /**
   * Ask the content script in ONE frame of the tab to post an approved answer; resolves with its
   * (unvalidated) reply. Rejects if no content script answers.
   */
  postChat(tabId: number, frameId: number, msg: PostChatMsg): Promise<unknown>;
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
  /** Wait for the content script's post_chat reply (default 10 s). */
  postReplyTimeoutMs?: number;
}

export const HEARTBEAT_MIN_MS = 15_000;
export const FRAME_STALE_MS = 45_000;
const BACKEND_CHECK_MS = 20_000;

export type FlushOutcome = 'idle' | 'not_paired' | 'backoff' | 'retry' | 'no_session' | 'unauthorized' | 'busy';
export type OutboxOutcome = 'idle' | 'not_paired' | 'not_capturing' | 'backoff' | 'retry' | 'unauthorized' | 'stopped';

export interface PublicState {
  pairing: Omit<Pairing, 'token'> | null;
  /** Where chat goes right now (the owner's active workshop), as last reported by the server. */
  workshop: CurrentWorkshop;
  capture: ActiveCapture | null;
  stats: Omit<Stats, 'frames'>;
  buffered: number;
  queueMax: number;
  delivery: Delivery;
  backend: Omit<Backend, 'lastHeartbeatAt'> & { lastHeartbeatAt: number | null };
  /** Answers posted into the meeting chat (popup line). */
  outbox: Pick<OutboxState, 'posted' | 'failed' | 'lastError' | 'lastResultAt'>;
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
  /** Running outbox loop (in-memory; a killed worker restarts it from the alarm/heartbeat). */
  private outboxLoop: Promise<OutboxOutcome> | null = null;
  /** Set when a poll was requested while the loop was running: poll once more before exiting. */
  private outboxKick = false;
  private outboxAbort: AbortController | null = null;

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
    if (v.kind === 'prompt') return this.handlePrompt(v.command.type, v.tabId);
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

  /** The join prompt in a meeting tab: may it offer to capture, and "start capturing this tab". */
  async handlePrompt(type: 'prompt_state' | 'prompt_start', tabId: number): Promise<{ ok: boolean; paired?: boolean; capturing?: boolean; error?: string }> {
    if (type === 'prompt_start') {
      const r = await this.startCapture(tabId, false);
      return r.ok ? { ok: true } : { ok: false, error: r.error };
    }
    const s = await load(this.d.kv, ['pairing', 'capture']);
    return { ok: true, paired: !!s.pairing && !s.pairing.invalid, capturing: s.capture?.tabId === tabId };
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
      const s = await load(this.d.kv, ['capture', 'pairing', 'queue', 'sentKeys', 'stats']);
      const cap = s.capture;
      if (!cap || cap.captureId !== captureId || !s.pairing) return { ok: false, stop: true };
      const now = this.now();
      const clientId = s.pairing.clientId;
      const entries: QueueEntry[] = messages.map((msg) => ({ clientId, captureId, enqueuedAt: now, msg }));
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
      const before = stats.state;
      const agg = aggregateFrames(stats.frames, now);
      if (agg) {
        stats.state = agg.state;
        stats.detail = agg.detail;
      }
      const changed = stats.state !== before;
      stats.platform = msg.platform;
      stats.skippedPrivate += msg.skippedPrivateDelta;
      stats.skippedAmbiguous += msg.skippedAmbiguousDelta;
      stats.skippedSelf += msg.skippedSelfDelta;
      if (msg.lastMessageObservedAt) stats.lastMessageObservedAt = Math.max(stats.lastMessageObservedAt ?? 0, msg.lastMessageObservedAt);
      await save(this.d.kv, { stats });
      return { ok: true, changed };
    });
    // A change of state ("starting" → capturing, chat panel closed, …) is told to the server at once,
    // not at the next routine heartbeat: the app and glasses should never show a stale status.
    if (res.ok) void this.heartbeat('changed' in res && res.changed === true);
    return { ok: res.ok, ...('stop' in res && res.stop ? { stop: true } : {}) };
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
      };
      const stats: Stats = { ...freshStats(), captureId: capture.captureId, platform, state: 'not_in_meeting', detail: 'Starting capture…' };
      const { delivery } = await load(this.d.kv, ['delivery']);
      // A user action is a good moment to retry immediately.
      delivery.nextAttemptAt = 0;
      const { outbox } = await load(this.d.kv, ['outbox']);
      outbox.nextAttemptAt = 0;
      await save(this.d.kv, { capture, stats, delivery, outbox });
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
    void this.pollOutbox();
    return { ok: true, state: await this.getPublicState() };
  }

  async stopCapture(
    reason: string,
    opts: { notifyTab?: boolean; finalState?: CaptureState; captureId?: string } = {},
  ): Promise<void> {
    await this.withLock(() => this.stopCaptureLocked(reason, { ...opts, notifyTab: opts.notifyTab ?? true }));
  }

  /**
   * Stop the active capture. Keeps pairing, queue and sentKeys (pending messages are still
   * delivered); clears the capture record and per-frame health.
   */
  private async stopCaptureLocked(
    reason: string,
    opts: { notifyTab?: boolean; finalState?: CaptureState; captureId?: string },
  ): Promise<void> {
    const s = await load(this.d.kv, ['capture', 'stats', 'pairing', 'queue']);
    const cap = s.capture;
    if (!cap) return;
    if (opts.captureId && opts.captureId !== cap.captureId) return;
    this.outboxAbort?.abort(); // end the outbox long-poll for this capture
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
    void this.pollOutbox();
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
      // The pairing belongs to an account, not a workshop. A new pairing (other server or other
      // client record — possibly another account) must not inherit buffered chat or posted ids.
      const samePairing = s.pairing?.clientId === p.clientId && s.pairing?.serverUrl === norm.baseUrl;
      if (!samePairing) {
        await this.stopCaptureLocked('Paired again', { notifyTab: true });
        await save(this.d.kv, { queue: [], sentKeys: [], delivery: { attempt: 0, nextAttemptAt: 0, batchLimit: BATCH_MAX, lastResult: null, serverSession: 'unknown', sessionId: null }, outbox: { attempt: 0, nextAttemptAt: 0, posted: 0, failed: 0, lastError: null, lastResultAt: null }, postedIds: [] });
      }
      const pairing: Pairing = {
        serverUrl: norm.baseUrl,
        token: p.token,
        clientId: p.clientId,
        expiresAt: p.expiresAt,
        pairedAt: this.now(),
        invalid: false,
        invalidReason: null,
      };
      const backend: Backend = { reachable: true, checkedAt: this.now(), error: null, lastHeartbeatAt: 0 };
      const workshop: CurrentWorkshop = { id: p.workshopId, title: p.workshopTitle, updatedAt: this.now() };
      await save(this.d.kv, { pairing, backend, workshop });
    });
    void this.flush();
    return { ok: true, state: await this.getPublicState() };
  }

  async unpair(): Promise<void> {
    await this.withLock(async () => {
      await this.stopCaptureLocked('Unpaired', { notifyTab: true });
      await this.d.kv.remove(['pairing', 'workshop', 'queue', 'sentKeys', 'delivery', 'backend', 'outbox', 'postedIds'].map((k) => STORAGE_PREFIX + k));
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
          const sel = selectBatch(s.queue, s.pairing.clientId, s.delivery.batchLimit);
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
      result(false, 409, 'No workshop or live session yet — buffering until the teacher starts one');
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

  /* ============================================================ outbox (post approved answers) */

  /**
   * Long-poll `GET /api/ingest/outbox` while a capture is active and post each item into the
   * captured tab's chat. Only one loop runs per worker; calling this while it runs makes it poll
   * once more before exiting. Resolves when the loop stops (capture stopped, unpaired, backoff).
   */
  pollOutbox(): Promise<OutboxOutcome> {
    if (this.outboxLoop) {
      this.outboxKick = true;
      return this.outboxLoop;
    }
    const run = this.runOutbox().finally(() => {
      if (this.outboxLoop === run) this.outboxLoop = null;
    });
    this.outboxLoop = run;
    return run;
  }

  private async runOutbox(): Promise<OutboxOutcome> {
    for (;;) {
      this.outboxKick = false;
      const s = await load(this.d.kv, ['pairing', 'capture', 'outbox']);
      if (!s.pairing || s.pairing.invalid) return 'not_paired';
      if (!s.capture) return 'not_capturing';
      const startedAt = this.now();
      if (s.outbox.nextAttemptAt > startedAt) {
        this.d.wake?.(s.outbox.nextAttemptAt - startedAt, () => void this.pollOutbox());
        return 'backoff';
      }
      const pairing = s.pairing;
      const ctrl = new AbortController();
      this.outboxAbort = ctrl;
      const res = await requestJson(this.d.fetch, `${pairing.serverUrl}/api/ingest/outbox?waitMs=${OUTBOX_WAIT_MS}`, {
        token: pairing.token,
        timeoutMs: OUTBOX_REQUEST_TIMEOUT_MS,
        signal: ctrl.signal,
      });
      if (this.outboxAbort === ctrl) this.outboxAbort = null;
      if (ctrl.signal.aborted) return 'stopped';

      const rawItems = res.kind === 'ok' ? (res.body as { items?: unknown } | null)?.items : undefined;
      if (res.kind !== 'ok' || !Array.isArray(rawItems)) {
        const unauthorized = res.kind === 'http' && (res.status === 401 || res.status === 403);
        const outcome = await this.withLock(async () => {
          const st = await load(this.d.kv, ['outbox', 'backend']);
          const now = this.now();
          if (res.kind === 'network') Object.assign(st.backend, { reachable: false, checkedAt: now, error: res.message });
          if (unauthorized) {
            await save(this.d.kv, { backend: st.backend });
            await this.invalidatePairingLocked(res.code ?? `HTTP ${res.status}`);
            return 'unauthorized' as const;
          }
          st.outbox.attempt += 1;
          st.outbox.nextAttemptAt = now + backoffDelay(st.outbox.attempt, this.random);
          await save(this.d.kv, { outbox: st.outbox, backend: st.backend });
          this.d.wake?.(st.outbox.nextAttemptAt - now, () => void this.pollOutbox());
          return 'retry' as const;
        });
        return outcome;
      }

      if (s.outbox.attempt > 0) {
        await this.withLock(async () => {
          const { outbox } = await load(this.d.kv, ['outbox']);
          await save(this.d.kv, { outbox: { ...outbox, attempt: 0, nextAttemptAt: 0 } });
        });
      }
      for (const raw of rawItems) {
        const item = OutboxItem.safeParse(raw);
        if (item.success) await this.processOutboxItem(item.data, pairing);
        else await this.rejectOutboxItem(raw, pairing);
      }

      if (rawItems.length === 0 && !this.outboxKick && this.now() - startedAt < OUTBOX_MIN_INTERVAL_MS) {
        // The server answered an empty poll at once (not long-polling): don't spin.
        this.d.wake?.(OUTBOX_MIN_INTERVAL_MS, () => void this.pollOutbox());
        return 'idle';
      }
    }
  }

  /** Post one leased item into the captured tab (never any other tab) and report the result. */
  async processOutboxItem(item: OutboxItem, pairing: Pairing): Promise<OutboxResultRequest> {
    type Plan = { report: OutboxResultRequest; count: boolean } | { post: { tabId: number; frameId: number; captureId: string } };
    const plan = await this.withLock<Plan>(async () => {
      const s = await load(this.d.kv, ['capture', 'postedIds', 'stats']);
      const prev = s.postedIds.find((r) => r.id === item.id);
      if (prev) {
        // Re-leased after a lost result report (or a worker restart): never type it twice.
        return {
          count: false,
          report:
            prev.outcome === 'posted'
              ? { ok: true, error: null, detail: 'Already posted in the meeting chat (not posted again)' }
              : { ok: false, error: prev.error ?? 'not_confirmed', detail: 'An earlier attempt may already have posted this; not posting it again' },
        };
      }
      if (!s.capture) return { count: true, report: { ok: false, error: 'not_capturing', detail: 'No capture is active in the browser extension' } };
      if (item.text.length > POST_TEXT_MAX) {
        return { count: true, report: { ok: false, error: 'text_too_long', detail: `Answer is ${item.text.length} chars (max ${POST_TEXT_MAX})` } };
      }
      const now = this.now();
      const frameId = pickPostFrame(s.stats.frames, now, FRAME_STALE_MS);
      if (frameId === null) {
        return { count: true, report: { ok: false, error: 'not_capturing', detail: 'The meeting page has not reported recently — is the tab still on the meeting?' } };
      }
      // Record before touching the page, so a worker killed mid-post never posts twice.
      await save(this.d.kv, { postedIds: rememberPosted(s.postedIds, { id: item.id, outcome: 'posting', at: now, error: null }) });
      return { post: { tabId: s.capture.tabId, frameId, captureId: s.capture.captureId } };
    });

    let report: OutboxResultRequest;
    let count = true;
    if ('report' in plan) {
      report = plan.report;
      count = plan.count;
    } else {
      const reply = await this.requestPost(plan.post.tabId, plan.post.frameId, {
        type: 'stagehand_post_chat',
        captureId: plan.post.captureId,
        id: item.id,
        text: item.text,
      });
      report = { ok: reply.ok, error: reply.ok ? null : (reply.error ?? 'post_failed'), detail: reply.detail.slice(0, 200) };
      await this.withLock(async () => {
        const { postedIds } = await load(this.d.kv, ['postedIds']);
        const next = reply.ok
          ? rememberPosted(postedIds, { id: item.id, outcome: 'posted', at: this.now(), error: null })
          : reply.dispatched
            ? rememberPosted(postedIds, { id: item.id, outcome: 'unconfirmed', at: this.now(), error: report.error })
            : forgetPosted(postedIds, item.id); // nothing was sent: a later re-lease may post it
        await save(this.d.kv, { postedIds: next });
      });
    }

    if (count) {
      await this.withLock(async () => {
        const { outbox } = await load(this.d.kv, ['outbox']);
        if (report.ok) outbox.posted += 1;
        else {
          outbox.failed += 1;
          outbox.lastError = report.error;
        }
        outbox.lastResultAt = this.now();
        await save(this.d.kv, { outbox });
      });
    }

    const res = await requestJson(this.d.fetch, `${pairing.serverUrl}/api/ingest/outbox/${encodeURIComponent(item.id)}/result`, {
      token: pairing.token,
      body: report,
    });
    if (res.kind === 'http' && (res.status === 401 || res.status === 403)) {
      await this.withLock(() => this.invalidatePairingLocked(res.code ?? `HTTP ${res.status}`));
    }
    // Other failures: the lease expires, the item is handed out again and the idempotency
    // record above makes us report the same outcome without posting twice.
    return report;
  }

/** An item that does not match the contract: report it (if it has an id) instead of retrying forever. */
  private async rejectOutboxItem(raw: unknown, pairing: Pairing): Promise<void> {
    const o = (raw ?? {}) as { id?: unknown; text?: unknown };
    if (typeof o.id !== 'string' || !o.id) return;
    const tooLong = typeof o.text === 'string' && o.text.length > POST_TEXT_MAX;
    const report: OutboxResultRequest = tooLong
      ? { ok: false, error: 'text_too_long', detail: `Answer is ${(o.text as string).length} chars (max ${POST_TEXT_MAX})` }
      : { ok: false, error: 'invalid_item', detail: 'Outbox item did not match the expected shape' };
    await this.withLock(async () => {
      const { outbox } = await load(this.d.kv, ['outbox']);
      await save(this.d.kv, { outbox: { ...outbox, failed: outbox.failed + 1, lastError: report.error, lastResultAt: this.now() } });
    });
    await requestJson(this.d.fetch, `${pairing.serverUrl}/api/ingest/outbox/${encodeURIComponent(o.id)}/result`, { token: pairing.token, body: report });
  }

  private async requestPost(tabId: number, frameId: number, msg: PostChatMsg): Promise<PostChatResult> {
    const timeoutMs = this.d.postReplyTimeoutMs ?? POST_REPLY_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<PostChatResult>((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, error: 'timeout', detail: `The meeting page did not answer within ${Math.round(timeoutMs / 1000)} s`, dispatched: true }),
        timeoutMs,
      );
    });
    const reply = this.d.tabs.postChat(tabId, frameId, msg).then(
      (raw): PostChatResult => {
        const p = PostChatResultSchema.safeParse(raw);
        // An unreadable reply means we cannot know whether it was sent: treat as dispatched.
        return p.success ? p.data : { ok: false, error: 'invalid_reply', detail: 'The meeting page sent an unexpected reply', dispatched: true };
      },
      (): PostChatResult => ({ ok: false, error: 'not_capturing', detail: 'The capture script is not running in the meeting tab', dispatched: false }),
    );
    try {
      return await Promise.race([reply, timeout]);
    } finally {
      clearTimeout(timer);
    }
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
    let outboxPending = false;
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
        const pending = (res.body as { outboxPending?: unknown } | null)?.outboxPending;
        if (typeof pending === 'number' && pending > 0) {
          outboxPending = true;
          // The server is reachable and has answers for us: skip any outbox backoff.
          const { outbox } = await load(this.d.kv, ['outbox']);
          if (outbox.nextAttemptAt > now) await save(this.d.kv, { outbox: { ...outbox, nextAttemptAt: 0 } });
        }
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
        // The workshop chat is routed into right now (it follows the owner's active workshop).
        // Older servers omit these fields: keep what we know.
        const ws = HeartbeatResponse.pick({ workshopId: true, workshopTitle: true }).safeParse(res.body);
        const { pairing } = await load(this.d.kv, ['pairing']);
        if (ws.success && pairing?.clientId === plan.pairing.clientId) {
          const workshop: CurrentWorkshop = { id: ws.data.workshopId, title: ws.data.workshopTitle, updatedAt: now };
          await save(this.d.kv, { workshop });
        }
      }
    });
    if (res.kind === 'ok') void this.flush();
    // Fallback for a suspended worker / dropped long-poll: fetch right away.
    if (outboxPending) void this.pollOutbox();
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
    const s = await load(this.d.kv, ['pairing', 'workshop', 'capture', 'stats', 'queue', 'delivery', 'backend', 'outbox']);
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
      workshop: s.workshop,
      capture: s.capture,
      stats,
      buffered: s.queue.length,
      queueMax: QUEUE_MAX,
      delivery: s.delivery,
      backend: { ...backend, lastHeartbeatAt: lastHeartbeatAt || null },
      outbox: { posted: s.outbox.posted, failed: s.outbox.failed, lastError: s.outbox.lastError, lastResultAt: s.outbox.lastResultAt },
    };
  }
}
