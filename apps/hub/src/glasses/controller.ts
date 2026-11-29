import {
  buildGlassesPage,
  glassesFocusAlert,
  type Alert,
  type GlassesAction,
  type GlassesPage,
  type GlassesStatus,
  type GlassesViewState,
  type SavedQuestion,
  type Snapshot,
} from '@stagehand/shared';
import { describeError } from '../api/client';
import type { ActionInput, Hub } from '../store/hub';
import { Store } from '../store/store';
import type { GlassesInput } from './input';

export type RenderMode = 'sdk' | 'preview';

/** What the controller draws to: the real bridge or the labelled browser preview. */
export interface GlassesSink {
  readonly mode: RenderMode;
  /** Resolves to null when nothing had to be sent (page unchanged). */
  render(page: GlassesPage): Promise<{ ok: boolean; error: string | null; layoutChanged: boolean } | null>;
  /** Root-page double tap. SDK: shutDownPageContainer(1) (system exit confirmation). */
  exitToSystem(): Promise<void>;
  invalidate?(): void;
}

export interface DeviceSnapshot {
  connectType: string | null;
  model: string | null;
  batteryLevel: number | null;
  isWearing: boolean | null;
}

export interface ControllerState {
  page: GlassesPage | null;
  /** Selected menu index (authoritative in preview; last known native selection in SDK mode). */
  selection: number;
  busy: string | null;
  lastInput: string | null;
  exitRequested: boolean;
}

/** The one alert eligible for the glasses: the server's focusAlertId only (no fallback). */
export function focusedAlert(s: Snapshot | null): Alert | null {
  return s ? glassesFocusAlert(s) : null;
}

export function openQuestions(s: Snapshot | null): SavedQuestion[] {
  return s ? s.savedQuestions.filter((q) => q.status === 'open') : [];
}

const DONE_LABEL: Partial<Record<GlassesAction, string>> = {
  ack_alert: 'Acknowledged',
  dismiss_alert: 'Dismissed',
  save_question: 'Question saved',
  question_answered: 'Marked answered',
  question_defer: 'Deferred',
  start: 'Workshop started',
  resume: 'Resumed',
  pause: 'Paused',
  // Honest: approving only queues the answer; the extension confirms posting later
  // (the shared view-model footer then reads "Answer posted in chat").
  approve_answer: 'Answer sent to chat queue',
  skip_answer: 'Answer skipped',
};

/**
 * Glasses state machine shared by the SDK renderer and the browser preview:
 * view state (home / alert / questions), auto-focus of new alerts, gesture
 * handling and mapping of menu actions to SessionActions.
 */
export class GlassesController {
  readonly ui: Store<ControllerState>;
  private view: GlassesViewState = { page: 'home', questionIndex: 0 };
  private seenFocus = new Set<string>();
  private lastLayoutKey: string | null = null;
  private flash: { text: string; until: number } | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeHub: (() => void) | null = null;
  private lastSnapshot: Snapshot | null = null;
  private lastOnline: boolean | null = null;
  private lastNoWorkshop = false;
  /** Workshop of the last snapshot: a different one means the owner's active workshop changed. */
  private lastWorkshopId: string | null = null;
  private lastReport: { key: string; at: number } | null = null;
  private renderedAlertId: string | null = null;
  device: DeviceSnapshot = { connectType: null, model: null, batteryLevel: null, isWearing: null };
  private disposed = false;
  /**
   * After asking the system for the exit dialog we stop drawing, so we never
   * fight the system overlay. Any input / foreground event (or a timeout, in
   * case the user cancelled) resumes with a full rebuild.
   */
  private suspendedUntil = 0;
  static readonly EXIT_SUSPEND_MS = 10_000;

  constructor(
    private readonly hub: Hub,
    private readonly sink: GlassesSink,
  ) {
    this.ui = new Store<ControllerState>({ page: null, selection: 0, busy: null, lastInput: null, exitRequested: false });
  }

  start(tickMs = 1000): void {
    this.unsubscribeHub = this.hub.store.subscribe(() => this.onHubChange());
    this.onHubChange(true);
    if (tickMs > 0) this.tickTimer = setInterval(() => void this.render(), tickMs);
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeHub?.();
    this.unsubscribeHub = null;
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
  }

  get viewState(): GlassesViewState {
    return { ...this.view };
  }

  setDevice(d: Partial<DeviceSnapshot>): void {
    this.device = { ...this.device, ...d };
    this.report(true);
  }

  private onHubChange(force = false): void {
    const st = this.hub.state;
    const online = st.live === 'open';
    if (!force && st.snapshot === this.lastSnapshot && online === this.lastOnline && st.noWorkshop === this.lastNoWorkshop) return;
    const snapChanged = st.snapshot !== this.lastSnapshot;
    this.lastSnapshot = st.snapshot;
    this.lastOnline = online;
    this.lastNoWorkshop = st.noWorkshop;
    const wid = st.snapshot?.workshop.id ?? null;
    if ((wid && this.lastWorkshopId && wid !== this.lastWorkshopId) || st.noWorkshop) this.resetForNewWorkshop();
    this.lastWorkshopId = st.noWorkshop ? null : (wid ?? this.lastWorkshopId);
    // While an action is in flight, focus rules run after it completes (see send()).
    if (snapChanged && !this.ui.get().busy) this.applyFocusRules(st.snapshot);
    void this.render();
  }

  /** The phone now follows another workshop (or none): drop per-workshop view state. */
  private resetForNewWorkshop(): void {
    this.view = { page: 'home', questionIndex: 0 };
    this.flash = null;
    this.renderedAlertId = null;
  }

  /** New alert (or a recurrence) becoming the focus switches to the alert page exactly once. */
  private applyFocusRules(s: Snapshot | null): void {
    if (!s) return;
    if (s.focusAlertId) {
      const a = s.alerts.find((x) => x.id === s.focusAlertId && x.status === 'open');
      if (a) {
        const key = `${a.id}#${a.recurrence}`;
        if (!this.seenFocus.has(key)) {
          this.seenFocus.add(key);
          this.view = { ...this.view, page: 'alert' };
        }
      }
    }
    if (this.view.page === 'alert' && !focusedAlert(s)) this.view = { ...this.view, page: 'home' };
    if (this.view.page === 'questions') {
      const n = openQuestions(s).length;
      if (n === 0) this.view = { page: 'home', questionIndex: 0 };
      else if (this.view.questionIndex >= n) this.view = { ...this.view, questionIndex: n - 1 };
    }
  }

  currentPage(): GlassesPage {
    const st = this.hub.state;
    const online = st.live === 'open';
    const offlineForMs = online || st.offlineSince === null ? 0 : Date.now() - st.offlineSince;
    let page = buildGlassesPage(st.snapshot, this.view, { online, offlineForMs }, this.hub.serverNow());
    // Same containers and menu as the connecting page (text upgrade only, no rebuild).
    if (!st.snapshot && st.noWorkshop) page = { ...page, body: 'Waiting for a workshop.\nCreate or import one on your phone.' };
    const busy = this.ui.get().busy;
    if (busy) return { ...page, footer: busy };
    if (this.flash) {
      if (Date.now() < this.flash.until) return { ...page, footer: this.flash.text };
      this.flash = null;
    }
    return page;
  }

  async render(): Promise<void> {
    if (this.disposed) return;
    if (this.suspendedUntil) {
      if (Date.now() < this.suspendedUntil) return;
      this.resumeDrawing();
    }
    const page = this.currentPage();
    if (page.layoutKey !== this.lastLayoutKey) {
      this.lastLayoutKey = page.layoutKey;
      this.ui.set({ selection: 0 });
    }
    this.ui.set({ page });
    const r = await this.sink.render(page);
    if (r) {
      if (r.layoutChanged) this.ui.set({ selection: 0 });
      this.renderedAlertId = page.kind === 'alert' ? (focusedAlert(this.hub.state.snapshot)?.id ?? null) : null;
      this.lastRender = { ok: r.ok, at: Date.now(), error: r.error };
      this.report(false);
    }
  }

  private resumeDrawing(): void {
    this.suspendedUntil = 0;
    this.ui.set({ exitRequested: false });
    this.sink.invalidate?.();
  }

  private lastRender: { ok: boolean; at: number; error: string | null } | null = null;

  status(): GlassesStatus {
    return {
      renderMode: this.sink.mode,
      bridge: this.sink.mode === 'sdk',
      connectType: this.device.connectType,
      model: this.device.model,
      batteryLevel: this.device.batteryLevel,
      isWearing: this.device.isWearing,
      lastRenderAt: this.lastRender?.at ?? null,
      lastRenderOk: this.lastRender?.ok ?? null,
      lastRenderedAlertId: this.renderedAlertId,
    };
  }

  /** Report to the hub (and via WS to the server); throttled unless something meaningful changed. */
  private report(force: boolean): void {
    const s = this.status();
    const key = JSON.stringify({ ...s, lastRenderAt: null });
    const now = Date.now();
    if (!force && this.lastReport && this.lastReport.key === key && now - this.lastReport.at < 10_000) return;
    this.lastReport = { key, at: now };
    this.hub.reportGlasses(s, this.lastRender && !this.lastRender.ok ? this.lastRender.error : null);
  }

  /* ---------------------------------------------------------------- input */

  async handleInput(input: GlassesInput): Promise<void> {
    if (this.disposed) return;
    this.ui.set({ lastInput: input.type });
    if (this.suspendedUntil && input.type !== 'exit') this.resumeDrawing();
    const page = this.ui.get().page ?? this.currentPage();
    switch (input.type) {
      case 'up':
      case 'down': {
        // SDK: the native list moves its own highlight; we only track it. Preview: we move it.
        const n = page.menu.length;
        let sel = this.ui.get().selection;
        if (input.index !== undefined) sel = input.index;
        else sel = input.type === 'up' ? sel - 1 : sel + 1;
        this.ui.set({ selection: Math.max(0, Math.min(n - 1, sel)) });
        return;
      }
      case 'click': {
        let idx = this.ui.get().selection;
        if (input.name) {
          const byName = page.menu.findIndex((m) => m.label === input.name);
          if (byName >= 0) idx = byName;
          else if (input.index !== undefined) idx = input.index;
        } else if (input.index !== undefined) idx = input.index;
        const item = page.menu[idx];
        if (!item) return;
        this.ui.set({ selection: idx });
        await this.run(item.action);
        return;
      }
      case 'double':
        if (page.kind === 'home' || page.kind === 'connecting') {
          this.ui.set({ exitRequested: true });
          await this.sink.exitToSystem();
          if (this.sink.mode === 'sdk') this.suspendedUntil = Date.now() + GlassesController.EXIT_SUSPEND_MS;
        } else {
          this.view = { ...this.view, page: 'home' };
          await this.render();
        }
        return;
      case 'foreground':
        this.sink.invalidate?.();
        this.hub.resume();
        await this.hub.refresh();
        await this.render();
        return;
      case 'background':
        return;
      case 'exit':
        this.dispose();
        return;
    }
  }

  /** Execute a glasses menu action. */
  async run(action: GlassesAction): Promise<void> {
    const s = this.hub.state.snapshot;
    switch (action) {
      case 'open_alert':
        this.view = { ...this.view, page: 'alert' };
        return this.render();
      case 'open_questions':
        this.view = { page: 'questions', questionIndex: 0 };
        return this.render();
      case 'question_next': {
        const n = openQuestions(s).length;
        this.view = { page: 'questions', questionIndex: n ? (this.view.questionIndex + 1) % n : 0 };
        return this.render();
      }
      case 'back':
        if (!s) {
          this.hub.resume();
          return;
        }
        this.view = { ...this.view, page: 'home' };
        return this.render();
      case 'start':
      case 'resume':
      case 'pause':
        return this.send(action, { type: action }, false);
      case 'next_section':
      case 'prev_section':
        // Stepping through the agenda is its own confirmation (the row changes): no "Done" note.
        return this.send(action, { type: action }, false, true);
      case 'ack_alert':
      case 'dismiss_alert':
      case 'save_question': {
        const a = focusedAlert(s);
        if (!a) return;
        const input: ActionInput =
          action === 'save_question'
            ? { type: 'save_question', alertId: a.id, text: null }
            : { type: action, alertId: a.id };
        return this.send(action, input, true);
      }
      case 'approve_answer':
      case 'skip_answer': {
        // Only the draft the teacher is looking at; the glasses never edit the text.
        const a = focusedAlert(s);
        const status = a?.answer?.status;
        if (!a || !(status === 'ready' || (action === 'approve_answer' && status === 'post_failed'))) return;
        // Stay on the alert so the posting state and Acknowledge/Dismiss remain in view.
        return this.send(action, { type: action, alertId: a.id }, false);
      }
      case 'question_answered':
      case 'question_defer': {
        const qs = openQuestions(s);
        const q = qs[Math.min(this.view.questionIndex, qs.length - 1)];
        if (!q) return;
        return this.send(action, { type: 'question_status', questionId: q.id, status: action === 'question_answered' ? 'answered' : 'deferred' }, false);
      }
    }
  }

  private async send(action: GlassesAction, input: ActionInput, goHome: boolean, quiet = false): Promise<void> {
    if (this.ui.get().busy) return; // one action at a time
    this.ui.set({ busy: quiet ? ' ' : 'Sending…' });
    await this.render();
    try {
      await this.hub.act(input);
      this.flash = quiet ? null : { text: `Done: ${DONE_LABEL[action] ?? action}`, until: Date.now() + 3000 };
      if (goHome) this.view = { ...this.view, page: 'home' };
    } catch (e) {
      this.flash = { text: `Failed: ${describeError(e)}`.slice(0, 30), until: Date.now() + 5000 };
    } finally {
      this.ui.set({ busy: null });
    }
    this.applyFocusRules(this.hub.state.snapshot);
    await this.render();
  }
}
