import { addAccountTokens } from './aiBudget.js';
import type { DB } from './db.js';
import {
  DEFAULT_SETTINGS,
  SensitivitySettings,
  type Alert,
  type ChatMessage,
  type PairedClient,
  type SavedQuestion,
  type Session,
  type TimerState,
  type Workshop,
  type AgendaSection,
  type HeartbeatRequest,
  type GlassesStatus,
} from '@stagehand/shared';
import { statusOf } from '@stagehand/shared';

/** Row ↔ entity mapping. All JSON columns are written by this module only. */

interface WorkshopRow {
  id: string; owner_id: string; title: string; total_duration_sec: number; sections_json: string;
  settings_json: string; calendar_json: string | null; created_at: number; updated_at: number; revision: number;
}
export function rowToWorkshop(r: WorkshopRow): Workshop {
  return {
    id: r.id,
    ownerId: r.owner_id,
    title: r.title,
    totalDurationSec: r.total_duration_sec,
    // The agenda: an ordered list of items the teacher steps through by hand (no per-item timers).
    sections: JSON.parse(r.sections_json) as AgendaSection[],
    settings: SensitivitySettings.parse({ ...DEFAULT_SETTINGS, ...JSON.parse(r.settings_json) }),
    calendar: r.calendar_json ? (JSON.parse(r.calendar_json) as Workshop['calendar']) : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    revision: r.revision,
  };
}
export function getWorkshop(db: DB, id: string): Workshop | null {
  const r = db.prepare('SELECT * FROM workshops WHERE id = ?').get(id) as WorkshopRow | undefined;
  return r ? rowToWorkshop(r) : null;
}
export function listWorkshops(db: DB, ownerId: string): Workshop[] {
  return (db.prepare('SELECT * FROM workshops WHERE owner_id = ? ORDER BY created_at DESC').all(ownerId) as unknown as WorkshopRow[]).map(rowToWorkshop);
}
export function insertWorkshop(db: DB, w: Workshop): void {
  db.prepare(
    'INSERT INTO workshops (id, owner_id, title, total_duration_sec, sections_json, settings_json, calendar_json, created_at, updated_at, revision) VALUES (?,?,?,?,?,?,?,?,?,?)',
  ).run(
    w.id, w.ownerId, w.title, w.totalDurationSec, JSON.stringify(w.sections), JSON.stringify(w.settings),
    w.calendar ? JSON.stringify(w.calendar) : null, w.createdAt, w.updatedAt, w.revision,
  );
}
export function updateWorkshop(db: DB, w: Workshop): void {
  db.prepare(
    'UPDATE workshops SET title=?, total_duration_sec=?, sections_json=?, settings_json=?, updated_at=?, revision=? WHERE id=?',
  ).run(w.title, w.totalDurationSec, JSON.stringify(w.sections), JSON.stringify(w.settings), w.updatedAt, w.revision, w.id);
}

interface SessionRow {
  id: string; workshop_id: string; owner_id: string; status: string; timer_json: string;
  created_at: number; updated_at: number; revision: number; seq: number; milestone_json: string | null; ai_tokens_used: number;
}
export interface SessionRecord {
  session: Session;
  seq: number;
  milestone: { key: string; message: string; at: number } | null;
  aiTokensUsed: number;
}
function rowToSession(r: SessionRow): SessionRecord {
  const timer = JSON.parse(r.timer_json) as TimerState;
  return {
    session: {
      id: r.id,
      workshopId: r.workshop_id,
      ownerId: r.owner_id,
      status: statusOf(timer),
      timer,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      revision: r.revision,
    },
    seq: r.seq,
    milestone: r.milestone_json ? (JSON.parse(r.milestone_json) as SessionRecord['milestone']) : null,
    aiTokensUsed: r.ai_tokens_used,
  };
}
export function getSession(db: DB, id: string): SessionRecord | null {
  const r = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
  return r ? rowToSession(r) : null;
}
/** The workshop's latest session that has not ended (the ingestion target). */
export function currentSession(db: DB, workshopId: string): SessionRecord | null {
  const r = db
    .prepare("SELECT * FROM sessions WHERE workshop_id = ? AND status != 'ended' ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(workshopId) as SessionRow | undefined;
  return r ? rowToSession(r) : null;
}
export function latestSession(db: DB, workshopId: string): SessionRecord | null {
  const r = db.prepare('SELECT * FROM sessions WHERE workshop_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(workshopId) as
    | SessionRow
    | undefined;
  return r ? rowToSession(r) : null;
}
export function insertSession(db: DB, s: Session): void {
  db.prepare(
    'INSERT INTO sessions (id, workshop_id, owner_id, status, timer_json, created_at, updated_at, revision, seq) VALUES (?,?,?,?,?,?,?,?,0)',
  ).run(s.id, s.workshopId, s.ownerId, s.status, JSON.stringify(s.timer), s.createdAt, s.updatedAt, s.revision);
}
export function saveSessionTimer(db: DB, id: string, timer: TimerState, now: number): void {
  db.prepare('UPDATE sessions SET timer_json = ?, status = ?, updated_at = ?, revision = revision + 1 WHERE id = ?').run(
    JSON.stringify(timer),
    statusOf(timer),
    now,
    id,
  );
}
export function setMilestone(db: DB, id: string, m: SessionRecord['milestone']): void {
  db.prepare('UPDATE sessions SET milestone_json = ? WHERE id = ?').run(m ? JSON.stringify(m) : null, id);
}
export function bumpSeq(db: DB, id: string): number {
  db.prepare('UPDATE sessions SET seq = seq + 1 WHERE id = ?').run(id);
  return (db.prepare('SELECT seq FROM sessions WHERE id = ?').get(id) as { seq: number }).seq;
}
/** Counts AI tokens against the session budget and against its account's daily budget. */
export function addAiTokens(db: DB, id: string, n: number, now: number): void {
  db.prepare('UPDATE sessions SET ai_tokens_used = ai_tokens_used + ? WHERE id = ?').run(n, id);
  const s = db.prepare('SELECT owner_id FROM sessions WHERE id = ?').get(id) as { owner_id: string } | undefined;
  if (s) addAccountTokens(db, s.owner_id, n, now);
}

/* ---------------------------------------------------------------- messages */

interface MessageRow {
  id: string; session_id: string; platform: string; native_id: string | null; source_key: string;
  original_timestamp: string | null; observed_at: number; received_at: number; author_key: string; author_name: string;
  identity_quality: string; text: string; scope: string; classification: string | null;
  classified_by: string | null; cluster_id: string | null;
}
export function rowToMessage(r: MessageRow): ChatMessage {
  return {
    id: r.id,
    sessionId: r.session_id,
    platform: r.platform as ChatMessage['platform'],
    nativeId: r.native_id,
    sourceKey: r.source_key,
    originalTimestamp: r.original_timestamp,
    observedAt: r.observed_at,
    receivedAt: r.received_at,
    authorKey: r.author_key,
    authorName: r.author_name,
    identityQuality: r.identity_quality as ChatMessage['identityQuality'],
    text: r.text,
    scope: r.scope as ChatMessage['scope'],
    classification: r.classification as ChatMessage['classification'],
    classifiedBy: r.classified_by as ChatMessage['classifiedBy'],
  };
}
/** Inserts unless (session, sourceKey) already exists. Returns true when inserted. */
export function insertMessageIfNew(db: DB, m: ChatMessage): boolean {
  const r = db
    .prepare(
      `INSERT OR IGNORE INTO messages (id, session_id, platform, native_id, source_key, original_timestamp, observed_at, received_at,
        author_key, author_name, identity_quality, text, scope, classification, classified_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      m.id, m.sessionId, m.platform, m.nativeId, m.sourceKey, m.originalTimestamp, m.observedAt, m.receivedAt,
      m.authorKey, m.authorName, m.identityQuality, m.text, m.scope, m.classification, m.classifiedBy,
    );
  return r.changes > 0;
}
export function setMessageClass(db: DB, id: string, cls: string, by: string, clusterId: string | null): void {
  db.prepare('UPDATE messages SET classification = ?, classified_by = ?, cluster_id = COALESCE(?, cluster_id) WHERE id = ?').run(cls, by, clusterId, id);
}
export function getMessages(db: DB, ids: string[]): ChatMessage[] {
  if (ids.length === 0) return [];
  const rows = db.prepare(`SELECT * FROM messages WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as unknown as MessageRow[];
  return rows.map(rowToMessage);
}
export function recentMessages(db: DB, sessionId: string, limit: number): ChatMessage[] {
  return (db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY observed_at DESC, rowid DESC LIMIT ?').all(sessionId, limit) as unknown as MessageRow[]).map(rowToMessage);
}
export function countMessages(db: DB, sessionId: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(sessionId) as { n: number }).n;
}
/** Retention bound: keep only the newest `max` messages for the session. */
export function pruneMessages(db: DB, sessionId: string, max: number): number {
  const r = db
    .prepare(
      `DELETE FROM messages WHERE session_id = ? AND id NOT IN (
         SELECT id FROM messages WHERE session_id = ? ORDER BY observed_at DESC, rowid DESC LIMIT ?)`,
    )
    .run(sessionId, sessionId, max);
  return Number(r.changes);
}

/* ------------------------------------------------------------------ alerts */

export function upsertAlert(db: DB, a: Alert, now: number): void {
  db.prepare(
    `INSERT INTO alerts (id, session_id, cluster_id, status, data_json, raised_at, updated_at) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET status = excluded.status, data_json = excluded.data_json, updated_at = excluded.updated_at`,
  ).run(a.id, a.sessionId, a.clusterId, a.status, JSON.stringify(a), a.raisedAt, now);
}
/** Alerts are stored as JSON; fields added later get their defaults here. */
function parseAlert(json: string): Alert {
  const a = JSON.parse(json) as Alert;
  return { ...a, answer: a.answer ?? null };
}
export function getAlert(db: DB, id: string): Alert | null {
  const r = db.prepare('SELECT data_json FROM alerts WHERE id = ?').get(id) as { data_json: string } | undefined;
  return r ? parseAlert(r.data_json) : null;
}
export function listAlerts(db: DB, sessionId: string, limit = 60): Alert[] {
  const rows = db
    .prepare(
      `SELECT data_json FROM alerts WHERE session_id = ?
       ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, raised_at DESC LIMIT ?`,
    )
    .all(sessionId, limit) as { data_json: string }[];
  return rows.map((r) => parseAlert(r.data_json));
}

/* --------------------------------------------------------- saved questions */

export function upsertQuestion(db: DB, q: SavedQuestion): void {
  db.prepare(
    `INSERT INTO saved_questions (id, session_id, source_alert_id, status, data_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET status = excluded.status, data_json = excluded.data_json, updated_at = excluded.updated_at`,
  ).run(q.id, q.sessionId, q.sourceAlertId, q.status, JSON.stringify(q), q.createdAt, q.updatedAt);
}
export function getQuestion(db: DB, id: string): SavedQuestion | null {
  const r = db.prepare('SELECT data_json FROM saved_questions WHERE id = ?').get(id) as { data_json: string } | undefined;
  return r ? (JSON.parse(r.data_json) as SavedQuestion) : null;
}
export function listQuestions(db: DB, sessionId: string): SavedQuestion[] {
  return (db.prepare('SELECT data_json FROM saved_questions WHERE session_id = ? ORDER BY created_at ASC').all(sessionId) as { data_json: string }[]).map(
    (r) => JSON.parse(r.data_json) as SavedQuestion,
  );
}

/* ----------------------------------------------------------------- clients */

interface ClientRow {
  id: string; owner_id: string; kind: string; label: string; created_at: number;
  last_seen_at: number | null; revoked_at: number | null; expires_at: number; status_json: string | null;
}
export function rowToClient(r: ClientRow): PairedClient {
  return {
    id: r.id,
    ownerId: r.owner_id,
    kind: r.kind as PairedClient['kind'],
    label: r.label,
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
    revokedAt: r.revoked_at,
    expiresAt: r.expires_at,
  };
}
/** Devices are paired to the owner's account (not to one workshop). */
export function listClients(db: DB, ownerId: string): (PairedClient & { status: unknown })[] {
  return (db.prepare('SELECT * FROM paired_clients WHERE owner_id = ? ORDER BY created_at DESC').all(ownerId) as unknown as ClientRow[]).map((r) => ({
    ...rowToClient(r),
    status: r.status_json ? JSON.parse(r.status_json) : null,
  }));
}
export function touchClient(db: DB, id: string, now: number, status?: unknown): void {
  if (status === undefined) db.prepare('UPDATE paired_clients SET last_seen_at = ? WHERE id = ?').run(now, id);
  else db.prepare('UPDATE paired_clients SET last_seen_at = ?, status_json = ? WHERE id = ?').run(now, JSON.stringify(status), id);
}

export interface StoredCaptureStatus extends HeartbeatRequest {
  receivedAt: number;
  sessionId: string | null;
}
export interface StoredPluginStatus {
  glasses: GlassesStatus;
  receivedAt: number;
}

/* ---------------------------------------------------------------- events */

export function appendEvent(db: DB, sessionId: string, seq: number, type: string, at: number, data: Record<string, unknown>, id: string): void {
  db.prepare('INSERT INTO session_events (id, session_id, seq, type, at, data_json) VALUES (?,?,?,?,?,?)').run(id, sessionId, seq, type, at, JSON.stringify(data));
}

/** Returns false if this clientActionId was already processed for the session. */
export function claimAction(db: DB, sessionId: string, clientActionId: string, type: string, now: number): boolean {
  const r = db.prepare('INSERT OR IGNORE INTO processed_actions (session_id, client_action_id, type, at) VALUES (?,?,?,?)').run(sessionId, clientActionId, type, now);
  return r.changes > 0;
}

export function recordMetric(db: DB, sessionId: string, kind: string, ref: string | null, valueMs: number, at: number): void {
  db.prepare('INSERT INTO metrics (session_id, kind, ref, value_ms, at) VALUES (?,?,?,?,?)').run(sessionId, kind, ref, Math.round(valueMs), at);
}
export function metricValues(db: DB, sessionId: string, kind: string): number[] {
  return (db.prepare('SELECT value_ms FROM metrics WHERE session_id = ? AND kind = ? ORDER BY value_ms').all(sessionId, kind) as { value_ms: number }[]).map((r) => r.value_ms);
}
