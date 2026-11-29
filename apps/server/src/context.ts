import { randomId, type AddContextSourceRequest, type ContextSource, type ContextSummary, type WorkshopContext } from '@stagehand/shared';
import type { DB } from './db.js';
import { HttpError } from './auth.js';
import * as repo from './repo.js';
import type { GoogleService } from './integrations/google.js';
import { driveFileId, fetchMaterial, type FetchedMaterial, type MaterialRef } from './integrations/materials.js';
import type { WebFetcher } from './integrations/web.js';
import type { Llm } from './intelligence/llm.js';
import { writeBrief, type MaterialDoc } from './intelligence/workshopAi.js';
import { ACCOUNT_BUDGET_REASON, type AiBudget } from './aiBudget.js';

/**
 * Workshop context ("materials"): the calendar event text, slides/docs/PDFs and linked pages Claude
 * reads to write a technical brief and to draft answers. Stored per workshop; before import, the
 * sources of a calendar candidate are kept under (owner, event id) and moved on import.
 */

interface SourceRow {
  id: string;
  owner_id: string;
  workshop_id: string | null;
  candidate_event_id: string | null;
  kind: ContextSource['kind'];
  title: string;
  url: string | null;
  text: string | null;
  pdf_base64: string | null;
  chars: number;
  status: ContextSource['status'];
  error: string | null;
  manual: number;
  fetched_at: number | null;
}

const rowToSource = (r: SourceRow): ContextSource => ({
  id: r.id,
  kind: r.kind,
  title: r.title,
  url: r.url,
  chars: r.chars,
  status: r.status,
  error: r.error,
  manual: r.manual === 1,
  fetchedAt: r.fetched_at,
});

export function contextSummary(db: DB, workshopId: string): ContextSummary {
  const c = db.prepare('SELECT status, updated_at FROM workshop_context WHERE workshop_id = ?').get(workshopId) as { status: WorkshopContext['status']; updated_at: number | null } | undefined;
  const n = (db.prepare("SELECT COUNT(*) AS n FROM context_sources WHERE workshop_id = ? AND status = 'ok'").get(workshopId) as { n: number }).n;
  return { status: c?.status ?? (n > 0 ? 'ready' : 'empty'), sourceCount: n, updatedAt: c?.updated_at ?? null };
}

export function insertSource(
  db: DB,
  s: { ownerId: string; workshopId: string | null; candidateEventId: string | null; manual: boolean; now: number },
  m: FetchedMaterial,
): string {
  const id = randomId('src');
  const chars = m.text?.length ?? 0;
  db.prepare(
    `INSERT INTO context_sources (id, owner_id, workshop_id, candidate_event_id, kind, title, url, text, pdf_base64, chars, status, error, manual, fetched_at, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, s.ownerId, s.workshopId, s.candidateEventId, m.kind, m.title.slice(0, 200), m.url, m.text, m.pdfBase64, chars, m.status, m.error, s.manual ? 1 : 0, s.now, s.now);
  return id;
}

export function docsFromRows(rows: { kind: string; title: string; url: string | null; text: string | null; pdf_base64: string | null }[]): MaterialDoc[] {
  return rows.map((r) => ({ kind: r.kind, title: r.title, url: r.url, text: r.text, pdfBase64: r.pdf_base64 }));
}

export interface ContextDeps {
  db: DB;
  llm: Llm;
  now: () => number;
  google: GoogleService;
  web: WebFetcher;
  fetchWebLinks: boolean;
  /** Per-account daily budget across all AI features. */
  budget: AiBudget;
  /** Called when a workshop's context changes (so snapshots refresh). */
  notifyWorkshop: (workshopId: string) => void;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

export class ContextService {
  private inflight = new Map<string, Promise<void>>();
  private rerun = new Set<string>();

  constructor(private readonly d: ContextDeps) {}

  get(workshopId: string): WorkshopContext {
    const c = this.d.db.prepare('SELECT * FROM workshop_context WHERE workshop_id = ?').get(workshopId) as
      | { status: WorkshopContext['status']; brief: string | null; error: string | null; updated_at: number | null }
      | undefined;
    const sources = (this.d.db.prepare('SELECT * FROM context_sources WHERE workshop_id = ? ORDER BY manual, created_at').all(workshopId) as unknown as SourceRow[]).map(rowToSource);
    const summary = contextSummary(this.d.db, workshopId);
    return { workshopId, status: c?.status ?? summary.status, sources, brief: c?.brief ?? null, error: c?.error ?? null, updatedAt: c?.updated_at ?? null };
  }

  /** Material documents (ok sources) for prompts. */
  docs(workshopId: string): MaterialDoc[] {
    const rows = this.d.db
      .prepare("SELECT kind, title, url, text, pdf_base64 FROM context_sources WHERE workshop_id = ? AND status = 'ok' ORDER BY manual DESC, created_at")
      .all(workshopId) as { kind: string; title: string; url: string | null; text: string | null; pdf_base64: string | null }[];
    return docsFromRows(rows);
  }

  brief(workshopId: string): string | null {
    return (this.d.db.prepare('SELECT brief FROM workshop_context WHERE workshop_id = ?').get(workshopId) as { brief: string | null } | undefined)?.brief ?? null;
  }

  async addSource(ownerId: string, workshopId: string, req: AddContextSourceRequest): Promise<WorkshopContext> {
    const now = this.d.now();
    if (req.kind === 'note') {
      insertSource(this.d.db, { ownerId, workshopId, candidateEventId: null, manual: true, now }, {
        kind: 'note', title: req.title, url: null, text: req.text, pdfBase64: null, status: 'ok', error: null,
      });
    } else {
      const fileId = driveFileId(req.url);
      if (!fileId && !this.d.fetchWebLinks) throw new HttpError(409, 'web_links_disabled', 'Fetching web links is turned off on this server');
      if (fileId && !this.d.google.isConnected(ownerId)) throw new HttpError(409, 'google_not_connected', 'Connect Google Calendar first to read Google Drive files');
      const ref: MaterialRef = fileId ? { kind: 'drive', url: req.url, title: null, fileId } : { kind: 'web', url: req.url, title: null, fileId: null };
      const m = await fetchMaterial({ google: this.d.google, web: this.d.web }, ownerId, ref);
      insertSource(this.d.db, { ownerId, workshopId, candidateEventId: null, manual: true, now }, m);
    }
    this.scheduleBrief(workshopId);
    return this.get(workshopId);
  }

  removeSource(workshopId: string, sourceId: string): WorkshopContext {
    const r = this.d.db.prepare('DELETE FROM context_sources WHERE id = ? AND workshop_id = ?').run(sourceId, workshopId);
    if (r.changes === 0) throw new HttpError(404, 'source_not_found', 'Source not found');
    this.scheduleBrief(workshopId);
    return this.get(workshopId);
  }

  /** Re-fetch every linked source (not notes / the calendar event text), then rewrite the brief. */
  async refetch(ownerId: string, workshopId: string): Promise<void> {
    const rows = this.d.db.prepare("SELECT * FROM context_sources WHERE workshop_id = ? AND url IS NOT NULL AND kind NOT IN ('note', 'calendar_event')").all(workshopId) as unknown as SourceRow[];
    for (const r of rows) {
      const fileId = driveFileId(r.url!);
      const ref: MaterialRef = fileId ? { kind: 'drive', url: r.url!, title: r.title, fileId } : { kind: 'web', url: r.url!, title: r.title, fileId: null };
      const m = await fetchMaterial({ google: this.d.google, web: this.d.web }, ownerId, ref);
      this.d.db
        .prepare('UPDATE context_sources SET kind=?, title=?, text=?, pdf_base64=?, chars=?, status=?, error=?, fetched_at=? WHERE id=?')
        .run(m.kind, m.title.slice(0, 200), m.text, m.pdfBase64, m.text?.length ?? 0, m.status, m.error, this.d.now(), r.id);
    }
  }

  rebuild(ownerId: string, workshopId: string): WorkshopContext {
    this.setStatus(workshopId, 'building', null);
    void this.refetch(ownerId, workshopId)
      .catch((e: unknown) => this.d.log('materials refetch failed', { workshopId, error: String(e) }))
      .finally(() => this.scheduleBrief(workshopId));
    return this.get(workshopId);
  }

  /** Coalesced brief (re)write; a second request during a run triggers exactly one more run. */
  scheduleBrief(workshopId: string): Promise<void> {
    const running = this.inflight.get(workshopId);
    if (running) {
      this.rerun.add(workshopId);
      return running;
    }
    const p = this.writeBriefNow(workshopId).finally(() => {
      this.inflight.delete(workshopId);
      if (this.rerun.delete(workshopId)) void this.scheduleBrief(workshopId);
    });
    this.inflight.set(workshopId, p);
    return p;
  }

  async drain(): Promise<void> {
    while (this.inflight.size) await Promise.all([...this.inflight.values()]);
  }

  private setStatus(workshopId: string, status: WorkshopContext['status'], error: string | null, brief?: string | null): void {
    const now = this.d.now();
    const exists = this.d.db.prepare('SELECT 1 FROM workshop_context WHERE workshop_id = ?').get(workshopId);
    if (!exists) {
      this.d.db.prepare('INSERT INTO workshop_context (workshop_id, status, brief, error, updated_at) VALUES (?,?,?,?,?)').run(workshopId, status, brief ?? null, error, now);
    } else if (brief !== undefined) {
      this.d.db.prepare('UPDATE workshop_context SET status=?, brief=?, error=?, updated_at=? WHERE workshop_id=?').run(status, brief, error, now, workshopId);
    } else {
      this.d.db.prepare('UPDATE workshop_context SET status=?, error=?, updated_at=? WHERE workshop_id=?').run(status, error, now, workshopId);
    }
    this.d.notifyWorkshop(workshopId);
  }

  private async writeBriefNow(workshopId: string): Promise<void> {
    const w = repo.getWorkshop(this.d.db, workshopId);
    if (!w) return;
    const docs = this.docs(workshopId);
    if (docs.length === 0) return this.setStatus(workshopId, 'empty', null, null);
    if (!this.d.llm.available) return this.setStatus(workshopId, 'ready', `No brief: ${this.d.llm.unavailableReason ?? 'AI unavailable'}. Answers need the AI.`, null);
    if (!this.d.budget.left(w.ownerId)) return this.setStatus(workshopId, 'ready', `No brief: ${ACCOUNT_BUDGET_REASON}. Try Rebuild tomorrow (UTC).`);
    this.setStatus(workshopId, 'building', null);
    try {
      const r = await writeBrief(this.d.llm, w.title, docs);
      this.d.budget.add(w.ownerId, r.tokens);
      this.setStatus(workshopId, 'ready', null, r.brief);
    } catch (e) {
      this.d.budget.addFromError(w.ownerId, e);
      this.d.log('brief failed', { workshopId, error: String(e) });
      this.setStatus(workshopId, 'failed', 'Claude could not write the brief; try Rebuild', null);
    }
  }
}
