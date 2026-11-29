import {
  contentTokens,
  overlap,
  randomId,
  truncate,
  type AiStatus,
  type Alert,
  type ChatMessage,
  type EvidenceMessage,
  type MessageClass,
  type SensitivitySettings,
  type Workshop,
  LIMITS,
} from '@stagehand/shared';
import type { DB } from '../db.js';
import { tx } from '../db.js';
import * as repo from '../repo.js';
import { ACCOUNT_BUDGET_REASON, accountTokensToday } from '../aiBudget.js';
import { classifyByRules, TOPIC_PHRASES, TOPIC_TITLES, type Topic } from './rules.js';
import type { AiInput, Classifier, ValidatedAssignment } from './ai.js';

/**
 * Turns individual chat messages into a small number of evidence-backed,
 * de-duplicated alerts.
 *
 *  message ─► rules (instant) ─┬─► session problem / recovery / agreement ─► cluster
 *                              └─► ambiguous (blocker/question/unclear) ─► AI batch ─► cluster
 *                                                       (timeout/invalid/no key ─► labelled fallback grouping)
 *  cluster ─► evaluate(rolling window, distinct authors, cooldown) ─► alert raise / update / recurrence
 *
 * Counts are always computed here from validated cluster membership.
 */

export type Family = 'session' | 'blocker' | 'question';

export interface Member {
  messageId: string;
  authorKey: string;
  authorName: string;
  identityQuality: ChatMessage['identityQuality'];
  at: number;
  recovery: boolean;
  text: string;
}

export interface Cluster {
  id: string;
  sessionId: string;
  family: Family;
  topic: string;
  label: string;
  labelBy: 'rules' | 'ai' | 'fallback';
  tokens: string[];
  members: Member[];
  status: 'collecting' | 'alerted' | 'acknowledged' | 'dismissed';
  statusChangedAt: number | null;
  episodeStart: number;
  alertId: string | null;
  recurrence: number;
  createdAt: number;
  lastAt: number;
}

const MEMBERS_MAX = 60;

export interface EngineDeps {
  db: DB;
  now: () => number;
  classifier: Classifier;
  aiConfig: { debounceMs: number; maxBatch: number; sessionTokenBudget: number; timeoutMs: number; maxRetries: number; /** Per account per UTC day; 0 or missing = unlimited. */ accountDailyTokenBudget?: number };
  notify: (sessionId: string) => void;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

interface PendingAi {
  message: ChatMessage;
  ruleClass: MessageClass;
}

export class Engine {
  private clusters = new Map<string, Map<string, Cluster>>();
  private pending = new Map<string, PendingAi[]>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private inflight = new Map<string, Promise<void>>();
  private aiState: Omit<AiStatus, 'tokensUsed' | 'tokenBudget' | 'mode'> & { failing: boolean };

  constructor(private readonly d: EngineDeps) {
    const c = d.classifier;
    this.aiState = {
      provider: c.provider,
      model: c.model,
      reason: c.available ? 'Configured; not used yet' : c.unavailableReason,
      lastSuccessAt: null,
      lastErrorAt: null,
      failing: false,
    };
  }

  /* --------------------------------------------------------------- status */

  aiStatus(sessionId: string, settings: SensitivitySettings): AiStatus {
    const rec = repo.getSession(this.d.db, sessionId);
    const used = rec?.aiTokensUsed ?? 0;
    const accountBudget = this.d.aiConfig.accountDailyTokenBudget ?? 0;
    const accountUsed = rec ? accountTokensToday(this.d.db, rec.session.ownerId, this.d.now()) : 0;
    const base = { ...this.aiState, tokensUsed: used, tokenBudget: this.d.aiConfig.sessionTokenBudget, accountTokensUsed: accountUsed, accountTokenBudget: accountBudget };
    const { failing: _f, ...rest } = base;
    if (!settings.aiEnabled) return { ...rest, mode: 'disabled', reason: 'AI turned off in workshop settings — rules only' };
    if (!this.d.classifier.available) return { ...rest, mode: 'fallback' };
    if (used >= this.d.aiConfig.sessionTokenBudget) return { ...rest, mode: 'fallback', reason: 'AI token budget for this session reached — rules only' };
    if (accountBudget > 0 && accountUsed >= accountBudget) return { ...rest, mode: 'fallback', reason: `${ACCOUNT_BUDGET_REASON} — rules only until tomorrow (UTC)` };
    if (this.aiState.failing) return { ...rest, mode: 'fallback' };
    return { ...rest, mode: 'ai' };
  }

  /**
   * Whether new ambiguous messages should wait for the AI. After a failure we
   * use the deterministic fallback immediately for 60 s (circuit breaker) and
   * then probe the AI again so the system recovers on its own.
   */
  private aiUsable(sessionId: string, settings: SensitivitySettings): boolean {
    if (!settings.aiEnabled || !this.d.classifier.available || !this.budgetLeft(sessionId)) return false;
    if (this.aiState.failing && this.aiState.lastErrorAt !== null && this.d.now() - this.aiState.lastErrorAt < 60_000) return false;
    return true;
  }

  private budgetLeft(sessionId: string): boolean {
    const rec = repo.getSession(this.d.db, sessionId);
    if ((rec?.aiTokensUsed ?? 0) >= this.d.aiConfig.sessionTokenBudget) return false;
    const accountBudget = this.d.aiConfig.accountDailyTokenBudget ?? 0;
    return !rec || accountBudget <= 0 || accountTokensToday(this.d.db, rec.session.ownerId, this.d.now()) < accountBudget;
  }

  /* ------------------------------------------------------------- clusters */

  private load(sessionId: string): Map<string, Cluster> {
    let m = this.clusters.get(sessionId);
    if (!m) {
      m = new Map();
      const rows = this.d.db.prepare('SELECT data_json FROM clusters WHERE session_id = ?').all(sessionId) as { data_json: string }[];
      for (const r of rows) {
        const c = JSON.parse(r.data_json) as Cluster;
        m.set(c.id, c);
      }
      this.clusters.set(sessionId, m);
    }
    return m;
  }

  private save(c: Cluster): void {
    this.d.db
      .prepare(
        `INSERT INTO clusters (id, session_id, data_json, updated_at) VALUES (?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`,
      )
      .run(c.id, c.sessionId, JSON.stringify(c), this.d.now());
  }

  listClusters(sessionId: string): Cluster[] {
    return [...this.load(sessionId).values()];
  }

  forgetSession(sessionId: string): void {
    this.clusters.delete(sessionId);
    this.pending.delete(sessionId);
    const t = this.timers.get(sessionId);
    if (t) clearTimeout(t);
    this.timers.delete(sessionId);
  }

  private newCluster(sessionId: string, family: Family, topic: string, label: string, labelBy: Cluster['labelBy'], at: number): Cluster {
    const c: Cluster = {
      id: randomId('clu'),
      sessionId,
      family,
      topic,
      label,
      labelBy,
      tokens: [],
      members: [],
      status: 'collecting',
      statusChangedAt: null,
      episodeStart: at,
      alertId: null,
      recurrence: 0,
      createdAt: at,
      lastAt: at,
    };
    this.load(sessionId).set(c.id, c);
    return c;
  }

  private sessionCluster(sessionId: string, topic: Exclude<Topic, null>, at: number): Cluster {
    for (const c of this.load(sessionId).values()) if (c.family === 'session' && c.topic === topic) return c;
    return this.newCluster(sessionId, 'session', topic, TOPIC_TITLES[topic], 'rules', at);
  }

  private addMember(c: Cluster, m: ChatMessage, recovery: boolean): void {
    if (c.members.some((x) => x.messageId === m.id && x.recovery === recovery)) return;
    c.members.push({
      messageId: m.id,
      authorKey: m.authorKey,
      authorName: m.authorName,
      identityQuality: m.identityQuality,
      at: m.observedAt,
      recovery,
      text: truncate(m.text, 300),
    });
    c.members.sort((a, b) => a.at - b.at);
    if (c.members.length > MEMBERS_MAX) c.members.splice(0, c.members.length - MEMBERS_MAX);
    c.lastAt = Math.max(c.lastAt, m.observedAt);
    if (!recovery && c.tokens.length < 30 && c.members.filter((x) => !x.recovery).length <= 3) {
      c.tokens = [...new Set([...c.tokens, ...contentTokens(m.text)])].slice(0, 30);
    }
  }

  /* ------------------------------------------------------------ ingestion */

  /**
   * Process freshly-stored messages. Session problems, recoveries and
   * agreements are handled synchronously (fast path, target < 5 s end-to-end);
   * ambiguous messages are batched for the AI.
   */
  processMessages(workshop: Workshop, sessionId: string, messages: ChatMessage[]): void {
    const settings = workshop.settings;
    const touched = new Set<Cluster>();
    const useAi = this.aiUsable(sessionId, settings);
    tx(this.d.db, () => {
      for (const m of messages) {
        const rr = classifyByRules(m.text);
        let primary: MessageClass = rr.signals.find((s) => s.cls !== 'recovery')?.cls ?? rr.signals[0]?.cls ?? 'chatter';
        let clusterId: string | null = null;
        let deferred = false;
        for (const sig of rr.signals) {
          if (sig.cls === 'audio_problem' || sig.cls === 'video_problem' || sig.cls === 'screen_problem') {
            const c = this.sessionCluster(sessionId, sig.topic ?? (sig.cls === 'audio_problem' ? 'audio' : sig.cls === 'video_problem' ? 'video' : 'screen'), m.observedAt);
            this.addMember(c, m, false);
            touched.add(c);
            clusterId ??= c.id;
          } else if (sig.cls === 'recovery') {
            const c = this.recoveryTarget(sessionId, m, sig.topic);
            if (c) {
              this.addMember(c, m, true);
              touched.add(c);
              clusterId ??= c.id;
            }
          } else if (sig.cls === 'agreement') {
            const c = this.agreementTarget(sessionId, m);
            if (c) {
              this.addMember(c, m, false);
              touched.add(c);
              clusterId = c.id;
            } else primary = 'chatter';
          } else if (sig.cls === 'blocker' || sig.cls === 'question') {
            if (useAi) deferred = true;
            else {
              const c = this.fallbackGroup(sessionId, m, sig.cls === 'blocker' ? 'blocker' : 'question');
              touched.add(c);
              clusterId ??= c.id;
            }
          } else if (sig.cls === 'chatter' && rr.needsAi && useAi) {
            deferred = true;
          }
        }
        if (deferred) {
          this.enqueue(sessionId, { message: m, ruleClass: primary });
          repo.setMessageClass(this.d.db, m.id, primary, 'rules', clusterId);
        } else {
          repo.setMessageClass(this.d.db, m.id, primary, useAi || !(primary === 'blocker' || primary === 'question') ? 'rules' : 'fallback', clusterId);
        }
      }
      for (const c of touched) this.evaluate(c, settings, messages);
    });
    if (touched.size > 0) this.d.notify(sessionId);
  }

  private recoveryTarget(sessionId: string, m: ChatMessage, topic: Topic): Cluster | null {
    const all = [...this.load(sessionId).values()];
    if (topic) return all.find((c) => c.family === 'session' && c.topic === topic) ?? null;
    // Generic recovery ("works now", "not stuck anymore"): the most recent cluster this author complained in.
    const mine = all
      .filter((c) => c.members.some((x) => x.authorKey === m.authorKey && !x.recovery) && m.observedAt - c.lastAt < 30 * 60_000)
      .sort((a, b) => b.lastAt - a.lastAt);
    return mine[0] ?? null;
  }

  private agreementTarget(sessionId: string, m: ChatMessage): Cluster | null {
    const recent = [...this.load(sessionId).values()]
      .filter((c) => m.observedAt - c.lastAt <= 60_000 && c.members.some((x) => !x.recovery && x.messageId !== m.id))
      .sort((a, b) => b.lastAt - a.lastAt);
    return recent[0] ?? null;
  }

  private fallbackGroup(sessionId: string, m: ChatMessage, family: 'blocker' | 'question', label?: string): Cluster {
    const toks = contentTokens(m.text);
    let best: { c: Cluster; score: number } | null = null;
    for (const c of this.load(sessionId).values()) {
      if (c.family !== family) continue;
      if (m.observedAt - c.lastAt > 15 * 60_000) continue;
      const shared = toks.filter((t) => c.tokens.includes(t)).length;
      const score = overlap(toks, c.tokens);
      const ok = shared >= 2 || (shared >= 1 && score >= 0.5 && Math.min(toks.length, c.tokens.length) <= 2);
      if (ok && (!best || score > best.score)) best = { c, score };
    }
    const c = best?.c ?? this.newCluster(sessionId, family, '', label ?? '', 'fallback', m.observedAt);
    this.addMember(c, m, false);
    return c;
  }

  /* ------------------------------------------------------------------- AI */

  private enqueue(sessionId: string, p: PendingAi): void {
    const q = this.pending.get(sessionId) ?? [];
    q.push(p);
    this.pending.set(sessionId, q);
    if (!this.timers.has(sessionId)) {
      const t = setTimeout(() => {
        this.timers.delete(sessionId);
        void this.flush(sessionId);
      }, this.d.aiConfig.debounceMs);
      this.timers.set(sessionId, t);
    }
  }

  /** Wait for all queued/in-flight AI work (tests, shutdown). */
  async drain(): Promise<void> {
    for (let i = 0; i < 50; i++) {
      for (const [sid, t] of this.timers) {
        clearTimeout(t);
        this.timers.delete(sid);
        void this.flush(sid);
      }
      const inflight = [...this.inflight.values()];
      if (inflight.length === 0 && [...this.pending.values()].every((q) => q.length === 0)) return;
      await Promise.all(inflight);
      if (inflight.length === 0) await new Promise((r) => setTimeout(r, 0));
    }
  }

  async flush(sessionId: string): Promise<void> {
    const prev = this.inflight.get(sessionId);
    if (prev) await prev;
    const q = this.pending.get(sessionId) ?? [];
    if (q.length === 0) return;
    const batch = q.splice(0, this.d.aiConfig.maxBatch);
    const run = this.runBatch(sessionId, batch).finally(() => {
      this.inflight.delete(sessionId);
      if ((this.pending.get(sessionId)?.length ?? 0) > 0) void this.flush(sessionId);
    });
    this.inflight.set(sessionId, run);
    await run;
  }

  private async runBatch(sessionId: string, batch: PendingAi[]): Promise<void> {
    const rec = repo.getSession(this.d.db, sessionId);
    if (!rec) return;
    const workshop = repo.getWorkshop(this.d.db, rec.session.workshopId);
    if (!workshop) return;
    const settings = workshop.settings;
    const clusters = [...this.load(sessionId).values()]
      .filter((c) => c.family !== 'session' && this.d.now() - c.lastAt < 30 * 60_000)
      .sort((a, b) => b.lastAt - a.lastAt)
      .slice(0, 10);
    const input: AiInput = {
      workshopTitle: workshop.title,
      currentSection: workshop.sections[rec.session.timer.currentSectionIndex]?.title ?? null,
      messages: batch.map((p) => ({ id: p.message.id, author: p.message.authorName, text: p.message.text })),
      clusters: clusters.map((c) => ({
        id: c.id,
        kind: c.family === 'blocker' ? 'blocker' : 'question',
        label: c.label || truncate(c.members[0]?.text ?? '', 48),
        examples: c.members.filter((x) => !x.recovery).slice(0, 2).map((x) => x.text),
      })),
    };
    let assignments: ValidatedAssignment[] = [];
    let uncovered: string[] = batch.map((p) => p.message.id);
    let by: 'ai' | 'fallback' = 'fallback';
    // A budget that ran out while the batch waited is not a provider failure: use the fallback grouping without
    // tripping the circuit breaker (which is shared by every session on this server).
    const budgetOk = this.budgetLeft(sessionId);
    try {
      if (!budgetOk) throw new BudgetExhausted();
      const overall = new AbortController();
      const timer = setTimeout(() => overall.abort(), this.d.aiConfig.timeoutMs * (this.d.aiConfig.maxRetries + 1) + 1000);
      try {
        const res = await this.d.classifier.classify(input, overall.signal);
        assignments = res.assignments;
        uncovered = res.uncovered;
        repo.addAiTokens(this.d.db, sessionId, res.usage.inputTokens + res.usage.outputTokens, this.d.now());
      } finally {
        clearTimeout(timer);
      }
      by = 'ai';
      this.aiState = { ...this.aiState, failing: false, lastSuccessAt: this.d.now(), reason: null };
    } catch (e) {
      const usage = (e as { usage?: { inputTokens: number; outputTokens: number } }).usage;
      if (usage) repo.addAiTokens(this.d.db, sessionId, usage.inputTokens + usage.outputTokens, this.d.now());
      const reason = describeAiError(e);
      if (!(e instanceof BudgetExhausted)) this.aiState = { ...this.aiState, failing: true, lastErrorAt: this.d.now(), reason: `${reason} — using rules fallback` };
      this.d.log?.('ai classification failed; using fallback', { reason });
    }

    const byId = new Map(batch.map((p) => [p.message.id, p]));
    const touched = new Set<Cluster>();
    const created = new Map<string, Cluster>();
    tx(this.d.db, () => {
      for (const a of assignments) {
        const p = byId.get(a.messageId)!;
        const m = p.message;
        let clusterId: string | null = null;
        if (a.category === 'audio_problem' || a.category === 'video_problem' || a.category === 'screen_problem') {
          const c = this.sessionCluster(sessionId, a.category === 'audio_problem' ? 'audio' : a.category === 'video_problem' ? 'video' : 'screen', m.observedAt);
          this.addMember(c, m, false);
          touched.add(c);
          clusterId = c.id;
        } else if (a.category === 'recovery') {
          const c = this.recoveryTarget(sessionId, m, null);
          if (c) {
            this.addMember(c, m, true);
            touched.add(c);
            clusterId = c.id;
          }
        } else if (a.category === 'blocker' || a.category === 'question') {
          let c: Cluster | undefined;
          if (a.clusterId) c = this.load(sessionId).get(a.clusterId);
          else if (a.newCluster) {
            c = created.get(a.newCluster.key);
            if (!c) {
              c = this.newCluster(sessionId, a.category, '', a.newCluster.label, a.newCluster.label ? 'ai' : 'fallback', m.observedAt);
              created.set(a.newCluster.key, c);
            }
          }
          if (c) {
            this.addMember(c, m, false);
            touched.add(c);
            clusterId = c.id;
          }
        }
        repo.setMessageClass(this.d.db, m.id, a.category, 'ai', clusterId);
      }
      for (const id of uncovered) {
        const p = byId.get(id);
        if (!p) continue;
        if (p.ruleClass === 'blocker' || p.ruleClass === 'question') {
          const c = this.fallbackGroup(sessionId, p.message, p.ruleClass);
          touched.add(c);
          repo.setMessageClass(this.d.db, id, p.ruleClass, 'fallback', c.id);
        } else {
          repo.setMessageClass(this.d.db, id, p.ruleClass, 'fallback', null);
        }
      }
      for (const c of touched) this.evaluate(c, settings, batch.map((b) => b.message), by);
    });
    this.d.notify(sessionId);
  }

  /* ----------------------------------------------------------- evaluation */

  private thresholds(family: Family, s: SensitivitySettings): { min: number; windowMs: number } {
    if (family === 'session') return { min: s.sessionProblemMinAuthors, windowMs: s.sessionProblemWindowSec * 1000 };
    if (family === 'blocker') return { min: s.blockerMinAuthors, windowMs: s.blockerWindowSec * 1000 };
    return { min: s.repeatedQuestionMinAuthors, windowMs: s.repeatedQuestionWindowSec * 1000 };
  }

  /** Distinct (identifiable) complaining authors since `since`, within the rolling window ending now. */
  private windowAuthors(c: Cluster, since: number, windowMs: number, now: number): Set<string> {
    const set = new Set<string>();
    for (const x of c.members) {
      if (x.recovery || x.identityQuality === 'unknown') continue;
      if (x.at < since || x.at < now - windowMs) continue;
      set.add(x.authorKey);
    }
    return set;
  }

  /** Re-evaluate every cluster (periodic tick) so cooldown expiries are noticed. */
  tick(sessionId: string, settings: SensitivitySettings): void {
    let changed = false;
    tx(this.d.db, () => {
      for (const c of this.load(sessionId).values()) {
        if (c.status === 'acknowledged' || c.status === 'dismissed') {
          if (this.evaluate(c, settings, [])) changed = true;
        }
      }
    });
    if (changed) this.d.notify(sessionId);
  }

  /** Returns true when an alert was raised or updated. */
  evaluate(c: Cluster, settings: SensitivitySettings, trigger: ChatMessage[], by: 'rules' | 'ai' | 'fallback' = c.family === 'session' ? 'rules' : c.labelBy === 'ai' ? 'ai' : 'fallback'): boolean {
    const now = this.d.now();
    const { min, windowMs } = this.thresholds(c.family, settings);
    const db = this.d.db;
    let changed = false;

    if (c.status === 'acknowledged' || c.status === 'dismissed') {
      const cooldownMs = (c.status === 'acknowledged' ? settings.ackCooldownSec : settings.dismissCooldownSec) * 1000;
      const since = c.statusChangedAt ?? 0;
      if (now >= since + cooldownMs && this.windowAuthors(c, since, windowMs, now).size >= min) {
        // Materially new evidence after the cooldown → recurrence (new alert id).
        const post = c.members.filter((x) => !x.recovery && x.at >= since);
        c.episodeStart = post[0]?.at ?? now;
        c.recurrence += 1;
        c.status = 'collecting';
        c.alertId = null;
      } else {
        this.save(c);
        return false;
      }
    }

    const existing = c.alertId ? repo.getAlert(db, c.alertId) : null;
    if (c.status === 'collecting') {
      const reached = this.windowAuthors(c, c.episodeStart, windowMs, now).size >= min;
      if (existing && existing.status === 'open') {
        // Ordinary question alert gaining askers (may escalate to repeated question).
        repo.upsertAlert(db, this.buildAlert(c, existing, reached, by, trigger, now), now);
        if (reached) c.status = 'alerted';
        changed = true;
      } else if (reached || c.family === 'question') {
        const alert = this.buildAlert(c, null, reached, by, trigger, now);
        repo.upsertAlert(db, alert, now);
        if (alert.latencyMs !== null && reached) repo.recordMetric(db, c.sessionId, 'capture_to_alert', alert.id, alert.latencyMs, now);
        c.alertId = alert.id;
        if (reached) c.status = 'alerted';
        if (alert.category === 'question') this.capOrdinaryQuestions(c.sessionId, now);
        changed = true;
      }
    } else if (c.status === 'alerted' && existing && existing.status === 'open') {
      repo.upsertAlert(db, this.buildAlert(c, existing, true, by, trigger, now), now);
      changed = true;
    }
    this.save(c);
    return changed;
  }

  private capOrdinaryQuestions(sessionId: string, now: number): void {
    const open = repo.listAlerts(this.d.db, sessionId, 200).filter((a) => a.status === 'open' && a.category === 'question');
    if (open.length <= 15) return;
    for (const a of open.sort((x, y) => x.raisedAt - y.raisedAt).slice(0, open.length - 15)) {
      repo.upsertAlert(this.d.db, { ...a, status: 'resolved', statusChangedAt: now, revision: a.revision + 1 }, now);
    }
  }

  private buildAlert(c: Cluster, existing: Alert | null, reached: boolean, by: 'rules' | 'ai' | 'fallback', trigger: ChatMessage[], now: number): Alert {
    const episode = c.members.filter((x) => x.at >= c.episodeStart);
    const complaints = episode.filter((x) => !x.recovery);
    const known = complaints.filter((x) => x.identityQuality !== 'unknown');
    const authors = new Set(known.map((x) => x.authorKey));
    const n = authors.size;
    const complainers = new Set(complaints.map((x) => x.authorKey));
    const recovered = new Set(episode.filter((x) => x.recovery && complainers.has(x.authorKey)).map((x) => x.authorKey));
    const people = (k: number) => `${k} participant${k === 1 ? '' : 's'}`;
    let category: Alert['category'];
    let title: string;
    let body: string;
    let severity: number;
    if (c.family === 'session') {
      const topic = c.topic as Exclude<Topic, null>;
      category = 'session_problem';
      severity = 3;
      title = TOPIC_TITLES[topic] ?? 'Session issue';
      body = `${people(n)} ${TOPIC_PHRASES[topic] ?? 'report a problem'}.`;
    } else if (c.family === 'blocker') {
      category = 'shared_blocker';
      severity = 2;
      title = c.labelBy === 'ai' && c.label ? c.label : 'Shared blocker';
      const example = complaints[0]?.text ?? '';
      body = c.labelBy === 'ai' && c.label ? `${people(n)} report the same blocker.` : `${people(n)} stuck — e.g. “${truncate(example, 70)}”`;
    } else {
      category = reached ? 'repeated_question' : 'question';
      severity = reached ? 1 : 0;
      title = reached ? 'Repeated question' : 'Question';
      const rep = complaints[0]?.text ?? '';
      body = truncate(rep, 140) + (reached ? ` (asked by ${n})` : '');
    }
    if (recovered.size > 0 && c.family !== 'question') body += ` ${recovered.size} now say it works.`;
    const identityNote = known.some((x) => x.identityQuality === 'display_name')
      ? 'Counted by display name — names are not verified identities.'
      : null;
    const evidence: EvidenceMessage[] = episode.slice(-LIMITS.evidencePerAlertMax).map((x) => ({
      id: x.messageId,
      authorName: x.authorName,
      text: x.text,
      observedAt: x.at,
      isRecovery: x.recovery,
    }));
    const lastTrigger = trigger.filter((m) => episode.some((x) => x.messageId === m.id)).sort((a, b) => b.observedAt - a.observedAt)[0];
    const classifiedBy: Alert['classifiedBy'] = c.family === 'session' ? 'rules' : c.labelBy === 'ai' ? 'ai' : by === 'ai' ? 'ai' : 'fallback';
    const base = {
      sessionId: c.sessionId,
      clusterId: c.id,
      category,
      topic: c.topic || c.family,
      severity,
      title: truncate(title, 60),
      body: truncate(body, 200),
      supportingMessageIds: episode.map((x) => x.messageId),
      evidence,
      distinctAuthorCount: known.length > 0 ? n : null,
      identityNote,
      recoveredAuthorCount: recovered.size,
      firstObservedAt: episode[0]?.at ?? now,
      lastObservedAt: episode[episode.length - 1]?.at ?? now,
      recurrence: c.recurrence,
      classifiedBy,
    };
    if (existing) {
      const escalated = existing.category === 'question' && category === 'repeated_question';
      return {
        ...existing,
        ...base,
        raisedAt: escalated ? now : existing.raisedAt,
        latencyMs: escalated && lastTrigger ? Math.max(0, now - lastTrigger.observedAt) : existing.latencyMs,
        revision: existing.revision + 1,
      };
    }
    return {
      id: randomId('alr'),
      ...base,
      answer: null,
      raisedAt: now,
      status: 'open',
      statusChangedAt: null,
      latencyMs: lastTrigger ? Math.max(0, now - lastTrigger.observedAt) : null,
      revision: 1,
    };
  }

  /* -------------------------------------------------------- teacher input */

  /** Mark a cluster acknowledged/dismissed so it does not immediately re-alert. */
  onAlertStatus(alert: Alert, status: 'acknowledged' | 'dismissed', now: number): void {
    const c = this.load(alert.sessionId).get(alert.clusterId);
    if (!c || c.alertId !== alert.id) return;
    c.status = status;
    c.statusChangedAt = now;
    this.save(c);
  }

  /** On restart: re-run classification for recent messages that never got classified. */
  recoverUnclassified(workshop: Workshop, sessionId: string, now: number): number {
    const rows = this.d.db
      .prepare('SELECT * FROM messages WHERE session_id = ? AND classification IS NULL AND observed_at > ? ORDER BY observed_at')
      .all(sessionId, now - 10 * 60_000) as unknown as Parameters<typeof repo.rowToMessage>[0][];
    const msgs = rows.map(repo.rowToMessage);
    if (msgs.length) this.processMessages(workshop, sessionId, msgs);
    return msgs.length;
  }
}

class BudgetExhausted extends Error {
  constructor() {
    super('AI token budget reached');
  }
}

function describeAiError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const name = e instanceof Error ? e.constructor.name : 'Error';
  if (/abort|timeout|timed out/i.test(msg) || /Timeout/.test(name)) return 'AI request timed out';
  if (/RateLimit/.test(name) || /429/.test(msg)) return 'AI rate limited';
  if (/Authentication|401/.test(name + msg)) return 'AI authentication failed (check ANTHROPIC_API_KEY)';
  if (/schema|parsable|validation/i.test(msg)) return 'AI returned invalid output';
  if (/refusal/i.test(msg)) return 'AI declined to classify';
  if (/budget/i.test(msg)) return 'AI token budget reached';
  return `AI error (${truncate(msg.replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]'), 80)})`;
}
