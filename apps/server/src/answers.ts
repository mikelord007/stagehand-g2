import { randomId, type Alert, type AnswerDraft, type OutboxItem } from '@stagehand/shared';
import type { DB } from './db.js';
import { tx } from './db.js';
import { HttpError } from './auth.js';
import * as repo from './repo.js';
import type { ContextService } from './context.js';
import { contextSummary } from './context.js';
import type { Llm } from './intelligence/llm.js';
import { draftAnswer } from './intelligence/workshopAi.js';
import { ACCOUNT_BUDGET_REASON, type AiBudget } from './aiBudget.js';

/**
 * Suggested answers for repeated questions / shared blockers, and the outbox the browser extension
 * drains to post *approved* answers into the meeting chat. Nothing is ever posted without an explicit
 * approve_answer action from the owner or the paired phone/glasses.
 */

export const ANSWERABLE: ReadonlySet<Alert['category']> = new Set(['repeated_question', 'shared_blocker']);
const LEASE_MS = 60_000;
const MAX_ATTEMPTS = 3;

export function answerState(prev: AnswerDraft | null, patch: Partial<AnswerDraft>, now: number): AnswerDraft {
  return {
    status: 'drafting',
    text: null,
    glassesText: null,
    sources: [],
    reason: null,
    edited: false,
    outboxId: null,
    ...(prev ?? {}),
    ...patch,
    updatedAt: now,
  };
}

function saveAnswer(db: DB, alert: Alert, answer: AnswerDraft, now: number, extra: Partial<Alert> = {}): Alert {
  const next = { ...alert, ...extra, answer, revision: alert.revision + 1 };
  repo.upsertAlert(db, next, now);
  return next;
}

/* --------------------------------------------------------------- actions (run inside Core's transaction) */

export function approveAnswer(db: DB, alert: Alert, text: string | undefined, now: number): { outboxId: string } {
  const a = alert.answer;
  const body = (text ?? a?.text ?? '').trim();
  if (!body) throw new HttpError(409, 'no_draft', 'There is no answer to post yet');
  if (a && (a.status === 'posting' || a.status === 'posted') && !text) return { outboxId: a.outboxId ?? '' };
  const workshopId = (db.prepare('SELECT workshop_id FROM sessions WHERE id = ?').get(alert.sessionId) as { workshop_id: string }).workshop_id;
  const id = randomId('obx');
  db.prepare("INSERT INTO outbox (id, workshop_id, session_id, alert_id, text, status, attempts, created_at, updated_at) VALUES (?,?,?,?,?,'pending',0,?,?)").run(
    id, workshopId, alert.sessionId, alert.id, body, now, now,
  );
  const edited = text !== undefined && text.trim() !== (a?.text ?? '').trim();
  const answer = answerState(a, { status: 'posting', text: body, edited: (a?.edited ?? false) || edited, outboxId: id, reason: null }, now);
  saveAnswer(db, alert, answer, now, alert.status === 'open' ? { status: 'acknowledged', statusChangedAt: now } : {});
  return { outboxId: id };
}

export function skipAnswer(db: DB, alert: Alert, now: number): void {
  if (!alert.answer || alert.answer.status === 'posting' || alert.answer.status === 'posted') return;
  saveAnswer(db, alert, answerState(alert.answer, { status: 'skipped' }, now), now);
}

/* ------------------------------------------------------------------ outbox (extension side) */

export function outboxPending(db: DB, workshopId: string, now: number): number {
  return (db
    .prepare("SELECT COUNT(*) AS n FROM outbox WHERE workshop_id = ? AND (status = 'pending' OR (status = 'leased' AND lease_until < ?))")
    .get(workshopId, now) as { n: number }).n;
}

/** Lease up to `max` items of the workshop's current session. Returns the items and sessions to refresh. */
export function leaseOutbox(db: DB, workshopId: string, now: number, max = 3): { items: OutboxItem[]; touched: Set<string> } {
  const touched = new Set<string>();
  const items: OutboxItem[] = [];
  tx(db, () => {
    const cur = repo.currentSession(db, workshopId);
    const rows = db
      .prepare("SELECT * FROM outbox WHERE workshop_id = ? AND (status = 'pending' OR (status = 'leased' AND lease_until < ?)) ORDER BY created_at")
      .all(workshopId, now) as { id: string; session_id: string; alert_id: string; text: string; attempts: number; created_at: number }[];
    for (const r of rows) {
      if (!cur || cur.session.id !== r.session_id) {
        finish(db, r.id, false, 'session_ended', 'The workshop run ended before the answer was posted', now, touched);
        continue;
      }
      if (r.attempts >= MAX_ATTEMPTS) {
        finish(db, r.id, false, 'timeout', 'The extension did not confirm posting', now, touched);
        continue;
      }
      if (items.length >= max) continue;
      db.prepare("UPDATE outbox SET status = 'leased', lease_until = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?").run(now + LEASE_MS, now, r.id);
      items.push({ id: r.id, sessionId: r.session_id, alertId: r.alert_id, text: r.text, createdAt: r.created_at });
    }
  });
  return { items, touched };
}

/** Extension reports the outcome. Returns the session to refresh, or null if unknown. */
export function outboxResult(db: DB, ownerId: string, id: string, ok: boolean, error: string | null, detail: string, now: number): string | null {
  const row = db
    .prepare('SELECT o.* FROM outbox o JOIN workshops w ON w.id = o.workshop_id WHERE o.id = ? AND w.owner_id = ?')
    .get(id, ownerId) as { session_id: string; status: string } | undefined;
  if (!row) throw new HttpError(404, 'outbox_not_found', 'Unknown outbox item');
  if (row.status === 'posted' || row.status === 'failed') return null;
  const touched = new Set<string>();
  tx(db, () => finish(db, id, ok, error, detail, now, touched));
  return row.session_id;
}

function finish(db: DB, id: string, ok: boolean, error: string | null, detail: string, now: number, touched: Set<string>): void {
  const row = db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as { session_id: string; alert_id: string };
  db.prepare('UPDATE outbox SET status = ?, error = ?, lease_until = NULL, updated_at = ? WHERE id = ?').run(ok ? 'posted' : 'failed', ok ? null : error ?? 'failed', now, id);
  const alert = repo.getAlert(db, row.alert_id);
  if (alert?.answer && alert.answer.outboxId === id) {
    const reason = ok ? null : (detail || POST_ERRORS[error ?? ''] || 'The extension could not post the answer').slice(0, 200);
    saveAnswer(db, alert, answerState(alert.answer, { status: ok ? 'posted' : 'post_failed', reason }, now), now);
  }
  touched.add(row.session_id);
}

const POST_ERRORS: Record<string, string> = {
  no_chat_input: 'Open the chat panel in the meeting tab, then try again',
  send_button_missing: "Couldn't find the chat send button",
  not_capturing: 'Chat capture is not running in the extension',
  not_confirmed: "Sent, but the message didn't show up in chat",
  timeout: 'The extension did not confirm posting',
  text_too_long: 'The answer is too long for the chat',
  session_ended: 'The workshop run ended before the answer was posted',
  chat_input_busy: 'The chat box already had text in it; clear it and try again',
  input_rejected: 'The meeting chat did not accept the text',
  empty_text: 'The answer was empty',
};

/* ------------------------------------------------------------------ drafting */

export interface AnswerDeps {
  db: DB;
  llm: Llm;
  context: ContextService;
  now: () => number;
  changed: (sessionId: string) => void;
  sessionTokenBudget: number;
  /** Per-account daily budget across all AI features. */
  budget: AiBudget;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

export class AnswerService {
  private inflight = new Map<string, Promise<void>>();

  constructor(private readonly d: AnswerDeps) {}

  /** Why answers cannot be drafted for this workshop right now, or null if they can. */
  unavailable(workshopId: string): string | null {
    if (!this.d.llm.available) return `Answer drafts need the AI (${this.d.llm.unavailableReason ?? 'unavailable'})`;
    if (contextSummary(this.d.db, workshopId).sourceCount === 0) return 'Add workshop materials first (calendar event, slides or links)';
    return null;
  }

  /** Called on every session change: start drafts for newly raised answerable alerts. */
  maybeDraft(sessionId: string): void {
    const rec = repo.getSession(this.d.db, sessionId);
    if (!rec || rec.session.status === 'ended') return;
    const w = repo.getWorkshop(this.d.db, rec.session.workshopId);
    if (!w || !w.settings.draftAnswers || !w.settings.aiEnabled || this.unavailable(w.id)) return;
    for (const a of repo.listAlerts(this.d.db, sessionId, 60)) {
      if (a.status !== 'open' || a.answer !== null || !ANSWERABLE.has(a.category) || this.inflight.has(a.id)) continue;
      void this.draft(a.id);
    }
  }

  /** Draft (or re-draft) an answer for one alert. */
  draft(alertId: string): Promise<void> {
    const running = this.inflight.get(alertId);
    if (running) return running;
    const p = this.run(alertId).finally(() => this.inflight.delete(alertId));
    this.inflight.set(alertId, p);
    return p;
  }

  async drain(): Promise<void> {
    while (this.inflight.size) await Promise.all([...this.inflight.values()]);
  }

  private update(alertId: string, patch: Partial<AnswerDraft>): void {
    const now = this.d.now();
    const cur = repo.getAlert(this.d.db, alertId);
    if (!cur) return;
    if (cur.answer && (cur.answer.status === 'posting' || cur.answer.status === 'posted')) return; // approved meanwhile
    saveAnswer(this.d.db, cur, answerState(cur.answer, patch, now), now);
    this.d.changed(cur.sessionId);
  }

  private async run(alertId: string): Promise<void> {
    const alert = repo.getAlert(this.d.db, alertId);
    if (!alert) return;
    const rec = repo.getSession(this.d.db, alert.sessionId);
    const w = rec ? repo.getWorkshop(this.d.db, rec.session.workshopId) : null;
    if (!rec || !w) return;
    const why = this.unavailable(w.id);
    if (why) return this.update(alertId, { status: 'no_answer', reason: why });
    if (rec.aiTokensUsed >= this.d.sessionTokenBudget) return this.update(alertId, { status: 'no_answer', reason: 'AI token budget for this session reached' });
    if (!this.d.budget.left(w.ownerId)) return this.update(alertId, { status: 'no_answer', reason: `${ACCOUNT_BUDGET_REASON}; answer drafts resume tomorrow (UTC)` });
    this.update(alertId, { status: 'drafting', reason: null, text: null, glassesText: null, sources: [] });
    try {
      const r = await draftAnswer(
        this.d.llm,
        { workshopTitle: w.title, brief: this.d.context.brief(w.id), docs: this.d.context.docs(w.id) },
        { label: alert.title, messages: alert.evidence.filter((e) => !e.isRecovery).map((e) => ({ author: e.authorName, text: e.text })) },
      );
      repo.addAiTokens(this.d.db, alert.sessionId, r.tokens, this.d.now());
      if (!r.canAnswer) return this.update(alertId, { status: 'no_answer', reason: r.reason, sources: r.sources });
      this.update(alertId, { status: 'ready', text: r.answer, glassesText: r.glassesText, sources: r.sources, reason: null, edited: false });
    } catch (e) {
      const usage = (e as { usage?: { inputTokens: number; outputTokens: number } }).usage;
      if (usage) repo.addAiTokens(this.d.db, alert.sessionId, usage.inputTokens + usage.outputTokens, this.d.now());
      this.d.log('answer draft failed', { alertId, error: String(e).slice(0, 200) });
      this.update(alertId, { status: 'failed', reason: 'Claude could not draft an answer' });
    }
  }
}
