import { LIMITS, type CalendarCandidate, type CalendarScanResponse, type WorkshopProposal, type WorkshopSummary } from '@stagehand/shared';
import type { DB } from './db.js';
import { HttpError, type Principal } from './auth.js';
import type { Core } from './core.js';
import { docsFromRows, insertSource, type ContextService } from './context.js';
import { GoogleError, type GEvent, type GoogleService } from './integrations/google.js';
import { fetchMaterial, materialRefs, meetingLink, type MaterialRef } from './integrations/materials.js';
import type { WebFetcher } from './integrations/web.js';
import type { Llm } from './intelligence/llm.js';
import { detectWorkshops, proposeAgenda, type DetectInputEvent } from './intelligence/workshopAi.js';
import { ACCOUNT_BUDGET_REASON, type AiBudget } from './aiBudget.js';

/**
 * Finds upcoming workshops on the owner's Google Calendar. Claude decides which events are
 * workshops the owner teaches and proposes an agenda from the event and its materials; the owner
 * turns a suggestion into a Stagehand workshop with one click (never automatically).
 */

interface StoredEvent {
  title: string;
  description: string;
  location: string;
  startsAt: number;
  endsAt: number;
  durationMin: number;
  attendeeCount: number;
  ownerIsOrganizer: boolean;
  hasVideoLink: boolean;
  attachmentTitles: string[];
  refs: MaterialRef[];
}

interface CandRow {
  event_id: string;
  event_updated: string;
  data_json: string;
  event_json: string;
}

const MAX_PROPOSALS_PER_SCAN = 6;
const DETECT_BATCH = 25;

export interface CalendarDeps {
  db: DB;
  core: Core;
  google: GoogleService;
  context: ContextService;
  llm: Llm;
  web: WebFetcher;
  now: () => number;
  days: number;
  fetchWebLinks: boolean;
  /** Per-account daily budget across all AI features. */
  budget: AiBudget;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Calendar descriptions are HTML; this is what the model and the context source get. */
export function descriptionText(html: string): string {
  return html
    .replace(/<a\b[^>]*href\s*=\s*"([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => `${label.replace(/<[^>]+>/g, '')} (${href.replace(/&amp;/g, '&')})`)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function eligibleEvent(ev: GEvent): boolean {
  if (ev.status === 'cancelled') return false;
  if (ev.eventType && ev.eventType !== 'default') return false;
  if (!ev.start?.dateTime || !ev.end?.dateTime) return false; // all-day
  const self = ev.attendees?.find((a) => a.self);
  if (self?.responseStatus === 'declined') return false;
  const dur = (Date.parse(ev.end.dateTime) - Date.parse(ev.start.dateTime)) / 60_000;
  return dur >= 15 && dur <= 12 * 60;
}

/** A workshop is its title and its length; the event gives both. */
function proposalFor(ev: { title: string; durationMin: number }): WorkshopProposal {
  return { title: ev.title.trim().slice(0, LIMITS.workshopTitleMax) || 'Workshop', totalDurationSec: Math.min(12 * 3600, Math.max(60, ev.durationMin * 60)), sections: [] };
}

export class CalendarService {
  private scanning = new Map<string, Promise<CalendarScanResponse>>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly d: CalendarDeps) {}

  list(ownerId: string): CalendarCandidate[] {
    const rows = this.d.db.prepare('SELECT data_json FROM calendar_candidates WHERE owner_id = ?').all(ownerId) as { data_json: string }[];
    const now = this.d.now();
    return rows
      .map((r) => JSON.parse(r.data_json) as CalendarCandidate)
      .filter((c) => c.endsAt > now - 6 * 3600_000 || c.status === 'imported')
      .sort((a, b) => a.startsAt - b.startsAt);
  }

  private row(ownerId: string, eventId: string): CandRow | null {
    return (this.d.db.prepare('SELECT * FROM calendar_candidates WHERE owner_id = ? AND event_id = ?').get(ownerId, eventId) as CandRow | undefined) ?? null;
  }

  private save(ownerId: string, c: CalendarCandidate, ev: StoredEvent, updated: string): void {
    this.d.db
      .prepare(
        `INSERT INTO calendar_candidates (owner_id, event_id, event_updated, data_json, event_json, updated_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(owner_id, event_id) DO UPDATE SET event_updated=excluded.event_updated, data_json=excluded.data_json, event_json=excluded.event_json, updated_at=excluded.updated_at`,
      )
      .run(ownerId, c.eventId, updated, JSON.stringify(c), JSON.stringify(ev), this.d.now());
  }

  scan(ownerId: string): Promise<CalendarScanResponse> {
    const running = this.scanning.get(ownerId);
    if (running) return running;
    const p = this.scanNow(ownerId).finally(() => this.scanning.delete(ownerId));
    this.scanning.set(ownerId, p);
    return p;
  }

  private async scanNow(ownerId: string): Promise<CalendarScanResponse> {
    if (!this.d.google.isConnected(ownerId)) throw new HttpError(409, 'google_not_connected', 'Connect Google Calendar first');
    const now = this.d.now();
    let events: GEvent[];
    try {
      events = (await this.d.google.listEvents(ownerId, now, now + this.d.days * 86400_000)).filter(eligibleEvent);
    } catch (e) {
      const msg = e instanceof GoogleError ? e.message : 'Could not read Google Calendar';
      this.d.google.setSyncResult(ownerId, msg);
      throw new HttpError(502, e instanceof GoogleError ? e.code : 'calendar_error', msg);
    }

    // 1. Upsert candidates; changed events go back to "pending" unless already imported/ignored.
    for (const ev of events) {
      const stored = this.toStored(ev);
      const prev = this.row(ownerId, ev.id);
      const prevC = prev ? (JSON.parse(prev.data_json) as CalendarCandidate) : null;
      const changed = !prev || prev.event_updated !== (ev.updated ?? '');
      const link = meetingLink(ev);
      const base: CalendarCandidate = {
        eventId: ev.id,
        title: stored.title,
        startsAt: stored.startsAt,
        endsAt: stored.endsAt,
        htmlLink: ev.htmlLink ?? null,
        meetingUrl: link.url,
        platform: link.platform,
        attendeeCount: stored.attendeeCount,
        materialCount: stored.refs.length,
        status: 'pending',
        detection: null,
        proposal: null,
        workshopId: null,
        updatedAt: now,
      };
      let c: CalendarCandidate;
      if (prevC && (prevC.status === 'imported' || prevC.status === 'ignored')) c = { ...base, status: prevC.status, detection: prevC.detection, proposal: prevC.proposal, workshopId: prevC.workshopId };
      else if (prevC && !changed) c = { ...base, status: prevC.status, detection: prevC.detection, proposal: prevC.proposal };
      else {
        c = base;
        this.d.db.prepare('DELETE FROM context_sources WHERE owner_id = ? AND candidate_event_id = ?').run(ownerId, ev.id);
      }
      this.save(ownerId, c, stored, ev.updated ?? '');
    }

    // 2. Claude: which pending events are workshops?
    const aiReason = !this.d.llm.available ? (this.d.llm.unavailableReason ?? 'AI unavailable') : !this.d.budget.left(ownerId) ? `${ACCOUNT_BUDGET_REASON}; workshops are detected again tomorrow (UTC)` : null;
    if (aiReason === null) {
      const pending = this.list(ownerId).filter((c) => c.status === 'pending');
      for (let i = 0; i < pending.length; i += DETECT_BATCH) {
        if (!this.d.budget.left(ownerId)) break;
        const batch = pending.slice(i, i + DETECT_BATCH);
        const input: DetectInputEvent[] = batch.map((c) => {
          const ev = this.stored(ownerId, c.eventId)!;
          return { id: c.eventId, title: ev.title, description: ev.description, startsAt: ev.startsAt, durationMin: ev.durationMin, attendeeCount: ev.attendeeCount, ownerIsOrganizer: ev.ownerIsOrganizer, hasVideoLink: ev.hasVideoLink, attachmentTitles: ev.attachmentTitles };
        });
        try {
          const r = await detectWorkshops(this.d.llm, input);
          this.d.budget.add(ownerId, r.tokens);
          for (const c of batch) {
            const res = r.results.get(c.eventId);
            if (!res) continue;
            this.update(ownerId, c.eventId, { status: res.isWorkshop ? 'suggested' : 'not_workshop', detection: { confidence: res.confidence, reason: res.reason } });
          }
        } catch (e) {
          this.d.budget.addFromError(ownerId, e);
          this.d.log('workshop detection failed', { error: String(e).slice(0, 200) });
        }
      }

      // 3. For suggested workshops: read the materials so the workshop is ready to import.
      const needProposal = this.list(ownerId).filter((c) => c.status === 'suggested' && !c.proposal).slice(0, MAX_PROPOSALS_PER_SCAN);
      for (const c of needProposal) {
        if (!this.d.budget.left(ownerId)) break;
        try {
          await this.prepare(ownerId, c.eventId);
        } catch (e) {
          this.d.budget.addFromError(ownerId, e);
          this.d.log('agenda proposal failed', { eventId: c.eventId, error: String(e).slice(0, 200) });
        }
      }
    }
    this.d.google.setSyncResult(ownerId, null);
    return { candidates: this.list(ownerId), scannedEvents: events.length, ai: aiReason === null ? 'used' : 'unavailable', aiReason };
  }

  private toStored(ev: GEvent): StoredEvent {
    const startsAt = Date.parse(ev.start!.dateTime!);
    const endsAt = Date.parse(ev.end!.dateTime!);
    const attendees = (ev.attendees ?? []).filter((a) => !a.resource);
    return {
      title: (ev.summary ?? '(no title)').slice(0, 300),
      description: descriptionText(ev.description ?? '').slice(0, 20_000),
      location: (ev.location ?? '').slice(0, 500),
      startsAt,
      endsAt,
      durationMin: Math.round((endsAt - startsAt) / 60_000),
      attendeeCount: attendees.length,
      ownerIsOrganizer: ev.organizer?.self === true || attendees.some((a) => a.self && a.organizer),
      hasVideoLink: meetingLink(ev).url !== null,
      attachmentTitles: (ev.attachments ?? []).map((a) => a.title ?? '').filter(Boolean),
      refs: materialRefs(ev, this.d.fetchWebLinks),
    };
  }

  private stored(ownerId: string, eventId: string): StoredEvent | null {
    const r = this.row(ownerId, eventId);
    return r ? (JSON.parse(r.event_json) as StoredEvent) : null;
  }

  private update(ownerId: string, eventId: string, patch: Partial<CalendarCandidate>): CalendarCandidate {
    const r = this.row(ownerId, eventId);
    if (!r) throw new HttpError(404, 'event_not_found', 'Calendar event not found; scan again');
    const c: CalendarCandidate = { ...(JSON.parse(r.data_json) as CalendarCandidate), ...patch, updatedAt: this.d.now() };
    this.d.db.prepare('UPDATE calendar_candidates SET data_json = ?, updated_at = ? WHERE owner_id = ? AND event_id = ?').run(JSON.stringify(c), this.d.now(), ownerId, eventId);
    return c;
  }

  /** Fetch the event's materials into candidate sources (once) and prepare the workshop to import. */
  private async prepare(ownerId: string, eventId: string): Promise<void> {
    const ev = this.stored(ownerId, eventId);
    if (!ev) return;
    await this.fetchCandidateMaterials(ownerId, eventId, ev);
    const proposal = proposalFor(ev);
    // The agenda comes from the event's own materials (slides first); without AI the workshop simply has none yet.
    if (this.d.llm.available && this.d.budget.left(ownerId)) {
      const rows = this.d.db.prepare("SELECT kind, title, url, text, pdf_base64 FROM context_sources WHERE owner_id = ? AND candidate_event_id = ? AND status = 'ok'").all(ownerId, eventId) as {
        kind: string; title: string; url: string | null; text: string | null; pdf_base64: string | null;
      }[];
      try {
        const r = await proposeAgenda(this.d.llm, { title: ev.title, durationMin: ev.durationMin }, docsFromRows(rows));
        this.d.budget.add(ownerId, r.tokens);
        proposal.sections = r.sections;
      } catch (e) {
        this.d.budget.addFromError(ownerId, e);
        this.d.log('agenda proposal failed', { error: String(e).slice(0, 200) });
      }
    }
    this.update(ownerId, eventId, { proposal });
  }

  private async fetchCandidateMaterials(ownerId: string, eventId: string, ev: StoredEvent): Promise<void> {
    const have = (this.d.db.prepare('SELECT COUNT(*) AS n FROM context_sources WHERE owner_id = ? AND candidate_event_id = ?').get(ownerId, eventId) as { n: number }).n;
    if (have > 0) return;
    const now = this.d.now();
    insertSource(this.d.db, { ownerId, workshopId: null, candidateEventId: eventId, manual: false, now }, {
      kind: 'calendar_event',
      title: `Calendar event: ${ev.title}`.slice(0, 200),
      url: null,
      text: [`Title: ${ev.title}`, `When: ${new Date(ev.startsAt).toISOString()} (${ev.durationMin} min)`, ev.location ? `Location: ${ev.location}` : '', '', ev.description].filter((x) => x !== '').join('\n'),
      pdfBase64: null,
      status: 'ok',
      error: null,
    });
    for (const ref of ev.refs) {
      const m = await fetchMaterial({ google: this.d.google, web: this.d.web }, ownerId, ref);
      insertSource(this.d.db, { ownerId, workshopId: null, candidateEventId: eventId, manual: false, now: this.d.now() }, m);
    }
  }

  async import(p: Principal, eventId: string, edited?: WorkshopProposal): Promise<WorkshopSummary> {
    const r = this.row(p.ownerId, eventId);
    if (!r) throw new HttpError(404, 'event_not_found', 'Calendar event not found; scan again');
    const c = JSON.parse(r.data_json) as CalendarCandidate;
    if (c.status === 'imported' && c.workshopId) throw new HttpError(409, 'already_imported', 'This event already has a workshop');
    const ev = JSON.parse(r.event_json) as StoredEvent;
    if (this.d.google.isConnected(p.ownerId)) await this.fetchCandidateMaterials(p.ownerId, eventId, ev);
    const base = edited ?? c.proposal ?? proposalFor(ev);
    // The app does not edit the agenda before import: keep the one prepared from the materials.
    const proposal: WorkshopProposal = { title: base.title, totalDurationSec: base.totalDurationSec, sections: base.sections.length ? base.sections : (c.proposal?.sections ?? []) };
    const summary = this.d.core.createWorkshop(
      p,
      { title: proposal.title, totalDurationSec: proposal.totalDurationSec, sections: proposal.sections },
      { eventId, startsAt: c.startsAt, endsAt: c.endsAt, meetingUrl: c.meetingUrl, htmlLink: c.htmlLink },
    );
    const wid = summary.workshop.id;
    this.d.db.prepare('UPDATE context_sources SET workshop_id = ?, candidate_event_id = NULL WHERE owner_id = ? AND candidate_event_id = ?').run(wid, p.ownerId, eventId);
    this.update(p.ownerId, eventId, { status: 'imported', workshopId: wid, proposal });
    void this.d.context.scheduleBrief(wid);
    return summary;
  }

  ignore(ownerId: string, eventId: string): void {
    this.update(ownerId, eventId, { status: 'ignored' });
    this.d.db.prepare('DELETE FROM context_sources WHERE owner_id = ? AND candidate_event_id = ?').run(ownerId, eventId);
  }

  /** Workshop deleted → its candidate can be imported again. */
  forgetWorkshop(ownerId: string, workshopId: string): void {
    for (const c of this.list(ownerId)) if (c.workshopId === workshopId) this.update(ownerId, c.eventId, { status: 'suggested', workshopId: null });
  }

  startAutoScan(minutes: number): void {
    if (minutes <= 0 || this.timer) return;
    this.timer = setInterval(() => {
      for (const owner of this.d.google.connectedOwners()) {
        this.scan(owner).catch((e: unknown) => this.d.log('scheduled calendar scan failed', { error: String(e).slice(0, 200) }));
      }
    }, minutes * 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async drain(): Promise<void> {
    while (this.scanning.size) await Promise.allSettled([...this.scanning.values()]);
  }
}
