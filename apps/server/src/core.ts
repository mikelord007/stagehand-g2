import {
  DEFAULT_SETTINGS,
  LIMITS,
  SensitivitySettings,
  authorKeyFromName,
  computeTimer,
  dueMilestones,
  initialTimer,
  mapClientTime,
  normalizeWhitespace,
  randomId,
  TimerError,
  type Alert,
  type CaptureStatus,
  type ChatMessage,
  type GlassesStatus,
  type HeartbeatRequest,
  type IngestBatchRequest,
  type IngestBatchResponse,
  type PluginStatus,
  type SavedQuestion,
  type Session,
  type SessionAction,
  type Snapshot,
  type Workshop,
  type WorkshopInput,
  type WorkshopPatch,
  type WorkshopSummary,
} from '@stagehand/shared';
import * as timer from '@stagehand/shared';
import type { Config } from './config.js';
import type { DB } from './db.js';
import { tx } from './db.js';
import * as repo from './repo.js';
import { HttpError, canAccessWorkshop, isApp, setActiveWorkshop, type Principal } from './auth.js';
import { Engine } from './intelligence/engine.js';
import type { Classifier } from './intelligence/ai.js';
import { approveAnswer, outboxPending, skipAnswer } from './answers.js';
import { contextSummary } from './context.js';

export const CAPTURE_STALE_MS = 45_000;

export interface CoreDeps {
  db: DB;
  config: Config;
  classifier: Classifier;
  now?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

type Listener = (sessionId: string, workshopId: string) => void;
type ActionListener = (sessionId: string, action: SessionAction) => void;

/**
 * Application core: authoritative state transitions. HTTP routes and the
 * WebSocket hub are thin layers over this class.
 */
export class Core {
  readonly db: DB;
  readonly config: Config;
  readonly engine: Engine;
  readonly now: () => number;
  private listeners = new Set<Listener>();
  private actionListeners = new Set<ActionListener>();
  /** Set by the app: why answer drafts are unavailable for a workshop (null = available). */
  answersUnavailable: (workshopId: string) => string | null = () => 'Answer drafts are not set up';
  /** clientId → live plugin status (also persisted on the client row). */
  readonly pluginLive = new Map<string, { connected: boolean; glasses: GlassesStatus | null; lastSeenAt: number }>();
  private log: NonNullable<CoreDeps['log']>;

  constructor(deps: CoreDeps) {
    this.db = deps.db;
    this.config = deps.config;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
    this.engine = new Engine({
      db: this.db,
      now: this.now,
      classifier: deps.classifier,
      aiConfig: deps.config.ai,
      notify: (sid) => this.changed(sid),
      log: this.log,
    });
  }

  /** Called after a (non-duplicate) session action has been committed. */
  onAction(l: ActionListener): () => void {
    this.actionListeners.add(l);
    return () => this.actionListeners.delete(l);
  }

  onChange(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  changed(sessionId: string): void {
    const rec = repo.getSession(this.db, sessionId);
    if (!rec) return;
    this.syncQuestions(sessionId);
    repo.bumpSeq(this.db, sessionId);
    for (const l of this.listeners) l(sessionId, rec.session.workshopId);
  }

  /* ------------------------------------------------------------ access */

  requireWorkshop(p: Principal, workshopId: string, need: 'read' | 'control' | 'manage'): Workshop {
    const w = repo.getWorkshop(this.db, workshopId);
    if (!w || !canAccessWorkshop(this.db, p, workshopId, need)) {
      // Same response for "missing" and "not yours" to avoid id probing.
      throw new HttpError(p.kind === 'extension' ? 403 : 404, 'workshop_not_found', 'Workshop not found');
    }
    return w;
  }

  requireSession(p: Principal, sessionId: string, need: 'read' | 'control' | 'manage'): { session: Session; workshop: Workshop } {
    const rec = repo.getSession(this.db, sessionId);
    if (!rec) throw new HttpError(404, 'session_not_found', 'Session not found');
    try {
      const workshop = this.requireWorkshop(p, rec.session.workshopId, need);
      return { session: rec.session, workshop };
    } catch {
      throw new HttpError(404, 'session_not_found', 'Session not found');
    }
  }

  /* --------------------------------------------------------- workshops */

  summary(w: Workshop): WorkshopSummary {
    const cur = repo.currentSession(this.db, w.id) ?? repo.latestSession(this.db, w.id);
    return { workshop: w, currentSession: cur?.session ?? null, clients: repo.listClients(this.db, w.ownerId).map(({ status: _s, ...c }) => c) };
  }

  listWorkshops(p: Principal): WorkshopSummary[] {
    if (!isApp(p)) throw new HttpError(403, 'forbidden', 'Not allowed');
    return repo.listWorkshops(this.db, p.ownerId).map((w) => this.summary(w));
  }

  createWorkshop(p: Principal, input: WorkshopInput, calendar: Workshop['calendar'] = null): WorkshopSummary {
    if (!isApp(p)) throw new HttpError(403, 'forbidden', 'Sign in to the app to create workshops');
    validateSections(input.sections);
    const now = this.now();
    const w: Workshop = {
      id: randomId('wks'),
      ownerId: p.ownerId,
      title: input.title,
      totalDurationSec: input.totalDurationSec,
      sections: input.sections,
      settings: SensitivitySettings.parse({ ...DEFAULT_SETTINGS, ...(input.settings ?? {}) }),
      calendar,
      createdAt: now,
      updatedAt: now,
      revision: 1,
    };
    tx(this.db, () => {
      repo.insertWorkshop(this.db, w);
      this.insertNewSession(w, now);
      setActiveWorkshop(this.db, w.ownerId, w.id);
    });
    return this.summary(w);
  }

  /** A workshop was picked in the app: every device of the account follows it unless another run is live. */
  selectWorkshop(p: Principal, workshopId: string): void {
    const w = this.requireWorkshop(p, workshopId, 'manage');
    setActiveWorkshop(this.db, w.ownerId, w.id);
    const cur = repo.currentSession(this.db, w.id) ?? repo.latestSession(this.db, w.id);
    if (cur) this.changed(cur.session.id);
  }

  private insertNewSession(w: Workshop, now: number): Session {
    const s: Session = {
      id: randomId('ses'),
      workshopId: w.id,
      ownerId: w.ownerId,
      status: 'ready',
      timer: initialTimer(),
      createdAt: now,
      updatedAt: now,
      revision: 1,
    };
    repo.insertSession(this.db, s);
    return s;
  }

  patchWorkshop(p: Principal, workshopId: string, patch: WorkshopPatch): WorkshopSummary {
    const w = this.requireWorkshop(p, workshopId, 'control');
    if (patch.expectedRevision !== undefined && patch.expectedRevision !== w.revision) {
      throw new HttpError(409, 'revision_conflict', 'The workshop was changed elsewhere; reload and try again');
    }
    if (patch.sections) validateSections(patch.sections);
    const now = this.now();
    const next: Workshop = {
      ...w,
      title: patch.title ?? w.title,
      totalDurationSec: patch.totalDurationSec ?? w.totalDurationSec,
      sections: patch.sections ?? w.sections,
      settings: patch.settings ? SensitivitySettings.parse({ ...w.settings, ...patch.settings }) : w.settings,
      updatedAt: now,
      revision: w.revision + 1,
    };
    const cur = repo.currentSession(this.db, workshopId);
    tx(this.db, () => {
      repo.updateWorkshop(this.db, next);
      if (cur && cur.session.timer.currentSectionIndex >= next.sections.length && next.sections.length > 0) {
        repo.saveSessionTimer(this.db, cur.session.id, { ...cur.session.timer, currentSectionIndex: next.sections.length - 1 }, now);
      }
    });
    if (cur) this.changed(cur.session.id);
    return this.summary(next);
  }

  deleteWorkshop(p: Principal, workshopId: string): void {
    this.requireWorkshop(p, workshopId, 'manage');
    const sessions = this.db.prepare('SELECT id FROM sessions WHERE workshop_id = ?').all(workshopId) as { id: string }[];
    tx(this.db, () => {
      this.db.prepare('DELETE FROM tokens WHERE workshop_id = ?').run(workshopId);
      this.db.prepare('DELETE FROM workshops WHERE id = ?').run(workshopId);
    });
    for (const s of sessions) this.engine.forgetSession(s.id);
    this.log('workshop deleted', { workshopId });
  }

  newSession(p: Principal, workshopId: string): Session {
    const w = this.requireWorkshop(p, workshopId, 'control');
    const now = this.now();
    const prev = repo.currentSession(this.db, workshopId);
    const s = tx(this.db, () => {
      if (prev && prev.session.status !== 'ended') {
        const t = prev.session.timer.startedAt === null ? { ...prev.session.timer, startedAt: now, endedAt: now } : timer.end(prev.session.timer, now);
        repo.saveSessionTimer(this.db, prev.session.id, t, now);
      }
      return this.insertNewSession(w, now);
    });
    if (prev) this.changed(prev.session.id);
    this.changed(s.id);
    return s;
  }

  /* ----------------------------------------------------------- actions */

  applyAction(p: Principal, sessionId: string, action: SessionAction): { duplicate: boolean } {
    const { session, workshop } = this.requireSession(p, sessionId, 'control');
    const now = this.now();
    const result = tx(this.db, () => {
      if (!repo.claimAction(this.db, sessionId, action.clientActionId, action.type, now)) return { duplicate: true };
      this.applyActionTx(session, workshop, action, now);
      return { duplicate: false };
    });
    if (!result.duplicate) {
      this.changed(sessionId);
      for (const l of this.actionListeners) l(sessionId, action);
    }
    return result;
  }

  private event(sessionId: string, type: string, data: Record<string, unknown>, now: number): void {
    const seq = (this.db.prepare('SELECT COUNT(*) AS n FROM session_events WHERE session_id = ?').get(sessionId) as { n: number }).n + 1;
    repo.appendEvent(this.db, sessionId, seq, type, now, data, randomId('evt'));
  }

  private applyActionTx(session: Session, workshop: Workshop, a: SessionAction, now: number): void {
    const t = session.timer;
    const n = workshop.sections.length;
    const wrap = (fn: () => timer.TimerState) => {
      try {
        return fn();
      } catch (e) {
        if (e instanceof TimerError) throw new HttpError(409, e.code, e.message);
        throw e;
      }
    };
    const saveTimer = (next: timer.TimerState, type: string, data: Record<string, unknown> = {}) => {
      repo.saveSessionTimer(this.db, session.id, next, now);
      this.event(session.id, type, data, now);
    };
    switch (a.type) {
      case 'start':
        setActiveWorkshop(this.db, workshop.ownerId, workshop.id);
        return saveTimer(wrap(() => timer.start(t, now)), 'session_started');
      case 'pause':
        return saveTimer(wrap(() => timer.pause(t, now)), 'session_paused');
      case 'resume':
        return saveTimer(wrap(() => timer.resume(t, now)), 'session_resumed');
      case 'end':
        return saveTimer(wrap(() => timer.end(t, now)), 'session_ended');
      case 'next_section':
        return saveTimer(wrap(() => timer.goToSection(t, t.currentSectionIndex + 1, n, now)), 'section_changed', { index: t.currentSectionIndex + 1 });
      case 'prev_section':
        return saveTimer(wrap(() => timer.goToSection(t, t.currentSectionIndex - 1, n, now)), 'section_changed', { index: t.currentSectionIndex - 1 });
      case 'go_to_section':
        return saveTimer(wrap(() => timer.goToSection(t, a.index, n, now)), 'section_changed', { index: a.index });
      case 'extend_section': {
        const sec = workshop.sections[t.currentSectionIndex];
        if (!sec) throw new HttpError(409, 'no_sections', 'Agenda has no sections');
        return saveTimer(wrap(() => timer.extendSection(t, sec.id, a.seconds)), 'time_extended', { scope: 'section', sectionId: sec.id, seconds: a.seconds });
      }
      case 'extend_workshop':
        return saveTimer(wrap(() => timer.extendWorkshop(t, a.seconds)), 'time_extended', { scope: 'workshop', seconds: a.seconds });
      case 'ack_alert':
      case 'dismiss_alert': {
        const alert = repo.getAlert(this.db, a.alertId);
        if (!alert || alert.sessionId !== session.id) throw new HttpError(404, 'alert_not_found', 'Alert not found');
        if (alert.status !== 'open') return; // idempotent: already handled elsewhere (e.g. other device)
        const status = a.type === 'ack_alert' ? 'acknowledged' : 'dismissed';
        repo.upsertAlert(this.db, { ...alert, status, statusChangedAt: now, revision: alert.revision + 1 }, now);
        this.engine.onAlertStatus(alert, status, now);
        this.event(session.id, a.type === 'ack_alert' ? 'alert_acknowledged' : 'alert_dismissed', { alertId: alert.id }, now);
        return;
      }
      case 'save_question': {
        let alert: Alert | null = null;
        if (a.alertId) {
          alert = repo.getAlert(this.db, a.alertId);
          if (!alert || alert.sessionId !== session.id) throw new HttpError(404, 'alert_not_found', 'Alert not found');
        }
        const text = a.text ?? (alert ? representativeQuestion(alert) : null);
        if (!text) throw new HttpError(400, 'question_text_required', 'Provide question text or an alert');
        const existing = alert ? repo.listQuestions(this.db, session.id).find((q) => q.sourceAlertId === alert!.id) : undefined;
        if (existing) {
          // One saved question per alert (repeated questions are listed automatically): saving it
          // again just means "noted", so the alert is acknowledged like a first save.
          if (alert && alert.status === 'open') {
            repo.upsertAlert(this.db, { ...alert, status: 'acknowledged', statusChangedAt: now, revision: alert.revision + 1 }, now);
            this.engine.onAlertStatus(alert, 'acknowledged', now);
          }
          return;
        }
        const q: SavedQuestion = {
          id: randomId('qst'),
          sessionId: session.id,
          text: text.slice(0, LIMITS.questionTextMax),
          sourceAlertId: alert?.id ?? null,
          evidence: alert?.evidence.filter((e) => !e.isRecovery) ?? [],
          status: 'open',
          createdAt: now,
          updatedAt: now,
          revision: 1,
        };
        repo.upsertQuestion(this.db, q);
        if (alert && alert.status === 'open') {
          repo.upsertAlert(this.db, { ...alert, status: 'acknowledged', statusChangedAt: now, revision: alert.revision + 1 }, now);
          this.engine.onAlertStatus(alert, 'acknowledged', now);
        }
        this.event(session.id, 'question_saved', { questionId: q.id, alertId: alert?.id ?? null }, now);
        return;
      }
      case 'request_answer': {
        const alert = this.sessionAlert(session.id, a.alertId);
        if (alert.category === 'session_problem') throw new HttpError(409, 'not_answerable', 'Audio/video/screen problems have no drafted answer');
        const why = this.answersUnavailable(workshop.id);
        if (why) throw new HttpError(409, 'answers_unavailable', why);
        if (alert.answer && (alert.answer.status === 'posting' || alert.answer.status === 'posted')) return;
        this.event(session.id, 'answer_requested', { alertId: alert.id }, now);
        return; // the AnswerService drafts after commit (onAction)
      }
      case 'approve_answer': {
        const alert = this.sessionAlert(session.id, a.alertId);
        const wasOpen = alert.status === 'open';
        const r = approveAnswer(this.db, alert, a.text, now);
        if (wasOpen) this.engine.onAlertStatus(alert, 'acknowledged', now);
        this.event(session.id, 'answer_approved', { alertId: alert.id, outboxId: r.outboxId, edited: a.text !== undefined }, now);
        return;
      }
      case 'skip_answer': {
        const alert = this.sessionAlert(session.id, a.alertId);
        skipAnswer(this.db, alert, now);
        this.event(session.id, 'answer_skipped', { alertId: alert.id }, now);
        return;
      }
      case 'question_status': {
        const q = repo.getQuestion(this.db, a.questionId);
        if (!q || q.sessionId !== session.id) throw new HttpError(404, 'question_not_found', 'Question not found');
        if (q.status === a.status) return;
        repo.upsertQuestion(this.db, { ...q, status: a.status, updatedAt: now, revision: q.revision + 1 });
        this.event(session.id, 'question_status', { questionId: q.id, status: a.status }, now);
        return;
      }
    }
  }

  private sessionAlert(sessionId: string, alertId: string): Alert {
    const alert = repo.getAlert(this.db, alertId);
    if (!alert || alert.sessionId !== sessionId) throw new HttpError(404, 'alert_not_found', 'Alert not found');
    return alert;
  }

  /* ---------------------------------------------------------- ingestion */

  ingest(p: Principal, req: IngestBatchRequest): IngestBatchResponse {
    if (p.kind !== 'extension') throw new HttpError(403, 'forbidden', 'Extension token required');
    if (!p.workshopId) throw new HttpError(409, 'no_active_session', 'No workshop yet; create one in the Stagehand app');
    const workshop = this.requireWorkshopForIngest(p);
    const cur = repo.currentSession(this.db, workshop.id);
    if (!cur) throw new HttpError(409, 'no_active_session', 'Workshop has no active session; start a new run in the Stagehand app');
    return this.ingestInto(workshop, cur.session.id, req);
  }

  private requireWorkshopForIngest(p: Principal): Workshop {
    const w = repo.getWorkshop(this.db, p.workshopId!);
    if (!w || w.ownerId !== p.ownerId) throw new HttpError(403, 'forbidden', 'Workshop not available');
    return w;
  }

  private ingestInto(workshop: Workshop, sessionId: string, req: IngestBatchRequest): IngestBatchResponse {
    const receivedAt = this.now();
    const fresh: ChatMessage[] = [];
    const rejected: IngestBatchResponse['rejected'] = [];
    let duplicates = 0;
    tx(this.db, () => {
      for (const im of req.messages) {
        if (im.scope !== 'everyone') {
          rejected.push({ sourceKey: im.sourceKey, reason: `scope_${im.scope}_not_accepted` });
          continue;
        }
        const text = normalizeWhitespace(im.text);
        if (!text) {
          rejected.push({ sourceKey: im.sourceKey, reason: 'empty_text' });
          continue;
        }
        const authorName = normalizeWhitespace(im.authorName) || 'Unknown';
        const identityQuality = im.authorId ? im.identityQuality : im.authorName.trim() ? (im.identityQuality === 'platform_id' ? 'display_name' : im.identityQuality) : 'unknown';
        const m: ChatMessage = {
          id: randomId('msg'),
          sessionId,
          platform: im.platform,
          nativeId: im.nativeId,
          sourceKey: im.sourceKey,
          originalTimestamp: im.originalTimestamp,
          observedAt: mapClientTime(im.observedAt, req.sentAt, receivedAt),
          receivedAt,
          authorKey: im.authorId ? `id:${im.platform}:${im.authorId}` : identityQuality === 'unknown' ? `unknown:${im.sourceKey}` : authorKeyFromName(authorName),
          authorName,
          identityQuality,
          text,
          scope: 'everyone',
          classification: null,
          classifiedBy: null,
        };
        if (repo.insertMessageIfNew(this.db, m)) fresh.push(m);
        else duplicates++;
      }
      if (fresh.length) repo.pruneMessages(this.db, sessionId, LIMITS.messagesPerSessionMax);
    });
    if (fresh.length) this.engine.processMessages(workshop, sessionId, fresh);
    return { accepted: fresh.length, duplicates, rejected, sessionId };
  }

  heartbeat(p: Principal, hb: HeartbeatRequest): { sessionId: string | null; outboxPending: number; workshopId: string | null; workshopTitle: string | null } {
    if (p.kind !== 'extension' || !p.clientId) throw new HttpError(403, 'forbidden', 'Extension token required');
    const now = this.now();
    if (!p.workshopId) {
      repo.touchClient(this.db, p.clientId, now, { ...hb, receivedAt: now, sessionId: null } satisfies repo.StoredCaptureStatus);
      return { sessionId: null, outboxPending: 0, workshopId: null, workshopTitle: null };
    }
    const w = this.requireWorkshopForIngest(p);
    const cur = repo.currentSession(this.db, w.id);
    const stored: repo.StoredCaptureStatus = { ...hb, receivedAt: now, sessionId: cur?.session.id ?? null };
    repo.touchClient(this.db, p.clientId, now, stored);
    if (cur) this.changed(cur.session.id);
    return { sessionId: cur?.session.id ?? null, outboxPending: outboxPending(this.db, w.id, now), workshopId: w.id, workshopTitle: w.title };
  }

  /* ------------------------------------------------------------ plugins */

  pluginConnected(clientId: string, connected: boolean): void {
    const prev = this.pluginLive.get(clientId);
    this.pluginLive.set(clientId, { connected, glasses: prev?.glasses ?? null, lastSeenAt: this.now() });
    repo.touchClient(this.db, clientId, this.now());
  }

  pluginStatus(clientId: string, sessionId: string | null, glasses: GlassesStatus): void {
    const now = this.now();
    const prev = this.pluginLive.get(clientId);
    this.pluginLive.set(clientId, { connected: true, glasses, lastSeenAt: now });
    repo.touchClient(this.db, clientId, now, { glasses, receivedAt: now } satisfies repo.StoredPluginStatus);
    if (sessionId && glasses.lastRenderedAlertId && glasses.lastRenderedAlertId !== prev?.glasses?.lastRenderedAlertId && glasses.lastRenderOk) {
      const alert = repo.getAlert(this.db, glasses.lastRenderedAlertId);
      if (alert && alert.sessionId === sessionId) {
        // Upper bound: includes WS delivery, bridge call and the status report round trip.
        repo.recordMetric(this.db, sessionId, glasses.renderMode === 'sdk' ? 'alert_to_render_sdk' : 'alert_to_render_preview', alert.id, now - alert.raisedAt, now);
      }
    }
  }

  /**
   * The Questions list keeps itself: every repeated question from chat is listed there without
   * anyone pressing "Save question", its askers stay up to date while it is open, and it is marked
   * answered when the approved answer has been posted into the meeting chat. Changes the teacher
   * makes afterwards (reopen, defer) are left alone.
   */
  private syncQuestions(sessionId: string): void {
    const alerts = repo.listAlerts(this.db, sessionId, 60).filter((a) => a.category === 'repeated_question');
    if (alerts.length === 0) return;
    const now = this.now();
    const bySource = new Map(repo.listQuestions(this.db, sessionId).filter((q) => q.sourceAlertId).map((q) => [q.sourceAlertId!, q]));
    for (const alert of alerts) {
      const evidence = alert.evidence.filter((e) => !e.isRecovery);
      const posted = alert.answer?.status === 'posted' ? alert.answer.updatedAt : null;
      const q = bySource.get(alert.id);
      if (!q) {
        // Not for alerts the teacher dismissed before they were listed, or whose chat was deleted.
        if (alert.status === 'dismissed' || evidence.length === 0) continue;
        const text = representativeQuestion(alert);
        if (!text) continue;
        const created: SavedQuestion = {
          id: randomId('qst'),
          sessionId,
          text: text.slice(0, LIMITS.questionTextMax),
          sourceAlertId: alert.id,
          evidence,
          status: posted !== null ? 'answered' : 'open',
          createdAt: now,
          updatedAt: now,
          revision: 1,
        };
        repo.upsertQuestion(this.db, created);
        this.event(sessionId, 'question_saved', { questionId: created.id, alertId: alert.id, auto: true }, now);
        continue;
      }
      if (q.status !== 'open') continue;
      if (posted !== null && q.updatedAt <= posted) {
        repo.upsertQuestion(this.db, { ...q, evidence: evidence.length ? evidence : q.evidence, status: 'answered', updatedAt: now, revision: q.revision + 1 });
        this.event(sessionId, 'question_status', { questionId: q.id, status: 'answered', auto: true }, now);
      } else if (evidence.length > q.evidence.length) {
        repo.upsertQuestion(this.db, { ...q, evidence, revision: q.revision + 1 }); // updatedAt marks status changes only
      }
    }
  }

  /* ----------------------------------------------------------- snapshot */

  snapshot(sessionId: string): Snapshot {
    const rec = repo.getSession(this.db, sessionId);
    if (!rec) throw new HttpError(404, 'session_not_found', 'Session not found');
    const workshop = repo.getWorkshop(this.db, rec.session.workshopId)!;
    const now = this.now();
    const alerts = repo.listAlerts(this.db, sessionId, 60);
    const eligible = alerts
      .filter((a) => a.status === 'open' && (a.category !== 'question' || workshop.settings.ordinaryQuestionsOnGlasses))
      .sort((a, b) => b.severity - a.severity || a.raisedAt - b.raisedAt);
    const clients = repo.listClients(this.db, workshop.ownerId).filter((c) => c.revokedAt === null);
    const capture: CaptureStatus[] = [];
    const plugins: PluginStatus[] = [];
    for (const c of clients) {
      if (c.kind === 'extension' && c.status) {
        const s = c.status as repo.StoredCaptureStatus;
        if (s.sessionId !== null && s.sessionId !== sessionId) continue;
        capture.push({
          clientId: c.id,
          label: c.label,
          platform: s.platform,
          state: s.state,
          detail: s.detail,
          lastHeartbeatAt: s.receivedAt,
          lastMessageObservedAt: s.lastMessageObservedAt === null ? null : mapClientTime(s.lastMessageObservedAt, s.sentAt, s.receivedAt, 24 * 3600_000),
          bufferedCount: s.bufferedCount,
          droppedCount: s.droppedCount,
          skippedPrivate: s.skippedPrivate,
          skippedAmbiguous: s.skippedAmbiguous,
          stale: now - s.receivedAt > CAPTURE_STALE_MS,
        });
      } else if (c.kind === 'plugin') {
        const live = this.pluginLive.get(c.id);
        const stored = c.status as repo.StoredPluginStatus | null;
        plugins.push({
          clientId: c.id,
          label: c.label,
          connected: live?.connected ?? false,
          lastSeenAt: c.lastSeenAt,
          glasses: live?.glasses ?? stored?.glasses ?? null,
        });
      }
    }
    capture.sort((a, b) => b.lastHeartbeatAt - a.lastHeartbeatAt);
    return {
      serverNow: now,
      seq: rec.seq,
      workshop,
      session: rec.session,
      alerts,
      focusAlertId: eligible[0]?.id ?? null,
      savedQuestions: repo.listQuestions(this.db, sessionId),
      milestone: rec.milestone,
      status: { capture, ai: this.engine.aiStatus(sessionId, workshop.settings), plugins },
      messageCount: repo.countMessages(this.db, sessionId),
      context: contextSummary(this.db, workshop.id),
    };
  }

  /* -------------------------------------------------------------- ticks */

  /** Called every second: milestones and alert cooldown expiry for live sessions. */
  tick(): void {
    const now = this.now();
    const rows = this.db.prepare("SELECT id FROM sessions WHERE status IN ('running','paused') OR (status = 'ready' AND updated_at > ?)").all(now - 6 * 3600_000) as { id: string }[];
    for (const { id } of rows) {
      const rec = repo.getSession(this.db, id);
      if (!rec) continue;
      const w = repo.getWorkshop(this.db, rec.session.workshopId);
      if (!w) continue;
      if (rec.session.status === 'running') {
        // Agenda items carry no time of their own, so only workshop-level warnings exist.
        const view = computeTimer(rec.session.timer, [], w.totalDurationSec, now);
        const due = dueMilestones(rec.session.timer, view);
        if (due.length) {
          const t = { ...rec.session.timer, firedMilestones: [...rec.session.timer.firedMilestones, ...due.map((d) => d.key)] };
          const latest = due[due.length - 1]!;
          tx(this.db, () => {
            this.db.prepare('UPDATE sessions SET timer_json = ? WHERE id = ?').run(JSON.stringify(t), id);
            repo.setMilestone(this.db, id, { key: latest.key, message: latest.message, at: now });
            for (const d of due) this.event(id, 'milestone', { key: d.key, message: d.message }, now);
          });
          this.changed(id);
        }
      }
      this.engine.tick(id, w.settings);
    }
  }

  /** After restart: classify any messages left unclassified by an interrupted AI batch. */
  recoverAfterRestart(): number {
    const now = this.now();
    const rows = this.db.prepare("SELECT id, workshop_id FROM sessions WHERE status != 'ended'").all() as { id: string; workshop_id: string }[];
    let n = 0;
    for (const r of rows) {
      const w = repo.getWorkshop(this.db, r.workshop_id);
      if (w) n += this.engine.recoverUnclassified(w, r.id, now);
    }
    return n;
  }

  /* --------------------------------------------------------------- data */

  deleteMessages(p: Principal, sessionId: string): { deleted: number } {
    this.requireSession(p, sessionId, 'manage');
    const now = this.now();
    const deleted = tx(this.db, () => {
      const r = this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
      this.db.prepare('DELETE FROM clusters WHERE session_id = ?').run(sessionId);
      // Alerts keep their status but lose quoted chat text.
      for (const a of repo.listAlerts(this.db, sessionId, 10_000)) {
        repo.upsertAlert(this.db, { ...a, evidence: [], supportingMessageIds: [], body: '[chat deleted]', revision: a.revision + 1 }, now);
      }
      for (const q of repo.listQuestions(this.db, sessionId)) {
        repo.upsertQuestion(this.db, { ...q, evidence: [], updatedAt: now, revision: q.revision + 1 });
      }
      this.event(sessionId, 'data_deleted', { what: 'messages' }, now);
      return Number(r.changes);
    });
    this.engine.forgetSession(sessionId);
    this.changed(sessionId);
    return { deleted };
  }

  messages(p: Principal, sessionId: string, limit: number): ChatMessage[] {
    this.requireSession(p, sessionId, 'read');
    return repo.recentMessages(this.db, sessionId, Math.min(Math.max(limit, 1), 500));
  }

  exportQuestions(p: Principal, sessionId: string): { unresolvedQuestions: SavedQuestion[]; markdown: string } {
    const { workshop, session } = this.requireSession(p, sessionId, 'read');
    const qs = repo.listQuestions(this.db, sessionId).filter((q) => q.status !== 'answered');
    const lines = [`# Unresolved questions — ${workshop.title}`, '', `Session ${session.id} · exported ${new Date(this.now()).toISOString()}`, ''];
    for (const q of qs) {
      lines.push(`- [${q.status}] ${q.text.replace(/\n/g, ' ')}`);
      for (const e of q.evidence.slice(0, 5)) lines.push(`  - ${e.authorName}: “${e.text.replace(/\n/g, ' ')}”`);
    }
    if (qs.length === 0) lines.push('_No unresolved questions._');
    return { unresolvedQuestions: qs, markdown: lines.join('\n') + '\n' };
  }

  metrics(p: Principal, sessionId: string) {
    this.requireSession(p, sessionId, 'read');
    const stat = (kind: string) => {
      const v = repo.metricValues(this.db, sessionId, kind);
      if (v.length === 0) return { count: 0, p50: null, p95: null, max: null };
      const q = (f: number) => v[Math.min(v.length - 1, Math.floor(f * (v.length - 1)))]!;
      return { count: v.length, p50: q(0.5), p95: q(0.95), max: v[v.length - 1]! };
    };
    return {
      captureToAlert: stat('capture_to_alert'),
      alertToRenderSdk: stat('alert_to_render_sdk'),
      alertToRenderPreview: stat('alert_to_render_preview'),
    };
  }
}

function validateSections(sections: { id: string }[]): void {
  const ids = new Set<string>();
  for (const s of sections) {
    if (ids.has(s.id)) throw new HttpError(400, 'duplicate_section_id', 'Section ids must be unique');
    ids.add(s.id);
  }
}

function representativeQuestion(a: Alert): string {
  const first = a.evidence.find((e) => !e.isRecovery);
  return first ? first.text : a.body;
}
