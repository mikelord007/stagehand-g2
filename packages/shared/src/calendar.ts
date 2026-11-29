import { z } from 'zod';
import { AgendaSection, LIMITS } from './schemas.js';

/* ------------------------------------------------------------------ google */

export const GoogleStatus = z.object({
  /** Server has GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET configured. */
  configured: z.boolean(),
  connected: z.boolean(),
  email: z.string().nullable(),
  scopes: z.array(z.string()),
  lastSyncAt: z.number().nullable(),
  lastError: z.string().nullable(),
  /** The redirect URI that must be registered on the Google OAuth client. */
  redirectUri: z.string().nullable(),
  /**
   * Whether Google will accept that redirect URI: it only allows http://localhost (sign in from the same computer)
   * or a public HTTPS host. 'unsupported' (e.g. http://192.168.1.4:8787) means connecting cannot work until the
   * server is given a public HTTPS STAGEHAND_PUBLIC_URL. Always sent by current servers (optional for older ones).
   */
  redirectReachable: z.enum(['localhost', 'public_https', 'unsupported']).optional(),
});
export type GoogleStatus = z.infer<typeof GoogleStatus>;
export type RedirectReachable = NonNullable<GoogleStatus['redirectReachable']>;

/** Classifies a server's public base URL the way Google's OAuth redirect URI rules do. */
export function redirectReachable(publicUrl: string): RedirectReachable {
  let u: URL;
  try {
    u = new URL(publicUrl);
  } catch {
    return 'unsupported';
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if ((u.protocol === 'http:' || u.protocol === 'https:') && (host === 'localhost' || host === '127.0.0.1' || host === '::1')) return 'localhost';
  if (u.protocol !== 'https:') return 'unsupported';
  if (/^[0-9.]+$/.test(host) || host.includes(':')) return 'unsupported'; // raw IP addresses are refused
  const labels = host.split('.');
  const tld = labels[labels.length - 1] ?? '';
  if (labels.length < 2 || !/^[a-z]{2,}$/.test(tld)) return 'unsupported';
  if (['local', 'localhost', 'lan', 'internal', 'home', 'localdomain', 'test', 'invalid', 'example'].includes(tld)) return 'unsupported';
  return 'public_https';
}

export const GoogleConnectResponse = z.object({ authUrl: z.string() });
export type GoogleConnectResponse = z.infer<typeof GoogleConnectResponse>;

/* ----------------------------------------------------------------- context */

export const ContextSourceKind = z.enum(['calendar_event', 'google_slides', 'google_doc', 'google_sheet', 'pdf', 'web_page', 'note']);
export type ContextSourceKind = z.infer<typeof ContextSourceKind>;

export const ContextSource = z.object({
  id: z.string(),
  kind: ContextSourceKind,
  title: z.string().max(200),
  url: z.string().nullable(),
  /** Extracted text length (0 for PDFs, which are read by the model directly). */
  chars: z.number().int().min(0),
  status: z.enum(['ok', 'failed', 'skipped']),
  error: z.string().max(200).nullable(),
  /** Added by the teacher (vs. found in the calendar event). */
  manual: z.boolean(),
  fetchedAt: z.number().nullable(),
});
export type ContextSource = z.infer<typeof ContextSource>;

export const WorkshopContext = z.object({
  workshopId: z.string(),
  status: z.enum(['empty', 'building', 'ready', 'failed']),
  sources: z.array(ContextSource),
  /** Claude's technical brief of all sources; what answers are grounded in (with the source text). */
  brief: z.string().nullable(),
  error: z.string().nullable(),
  updatedAt: z.number().nullable(),
});
export type WorkshopContext = z.infer<typeof WorkshopContext>;

export const AddContextSourceRequest = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('link'), url: z.string().url().max(2000) }),
  z.object({ kind: z.literal('note'), title: z.string().trim().min(1).max(120), text: z.string().trim().min(1).max(20000) }),
]);
export type AddContextSourceRequest = z.infer<typeof AddContextSourceRequest>;

/** Short context status carried in every snapshot. */
export const ContextSummary = z.object({
  status: WorkshopContext.shape.status,
  sourceCount: z.number().int(),
  updatedAt: z.number().nullable(),
});
export type ContextSummary = z.infer<typeof ContextSummary>;

/* ---------------------------------------------------------------- calendar */

export const WorkshopProposal = z.object({
  title: z.string().min(1).max(LIMITS.workshopTitleMax),
  totalDurationSec: z.number().int().min(60).max(12 * 3600),
  sections: z.array(AgendaSection).max(LIMITS.sectionsMax),
});
export type WorkshopProposal = z.infer<typeof WorkshopProposal>;

export const CalendarCandidateStatus = z.enum([
  /** Fetched, not yet looked at by the model. */
  'pending',
  /** The model thinks this is a workshop the owner teaches. */
  'suggested',
  'not_workshop',
  'imported',
  'ignored',
]);
export type CalendarCandidateStatus = z.infer<typeof CalendarCandidateStatus>;

export const CalendarCandidate = z.object({
  eventId: z.string(),
  title: z.string(),
  startsAt: z.number(),
  endsAt: z.number(),
  htmlLink: z.string().nullable(),
  meetingUrl: z.string().nullable(),
  platform: z.enum(['meet', 'zoom']).nullable(),
  attendeeCount: z.number().int().min(0),
  /** Links and attachments found in the event (not fetched until analysis). */
  materialCount: z.number().int().min(0),
  status: CalendarCandidateStatus,
  detection: z
    .object({
      confidence: z.number().min(0).max(1),
      reason: z.string().max(300),
    })
    .nullable(),
  /** Agenda Claude proposes from the event and its materials (only for suggested events). */
  proposal: WorkshopProposal.nullable(),
  workshopId: z.string().nullable(),
  updatedAt: z.number(),
});
export type CalendarCandidate = z.infer<typeof CalendarCandidate>;

export const CalendarScanResponse = z.object({
  candidates: z.array(CalendarCandidate),
  scannedEvents: z.number().int(),
  ai: z.enum(['used', 'unavailable']),
  /** Why Claude was not used for this scan (no key, daily account budget reached, …); null when it was. */
  aiReason: z.string().nullable().optional(),
});
export type CalendarScanResponse = z.infer<typeof CalendarScanResponse>;

export const ImportCandidateRequest = z.object({
  /** Optional edits to Claude's proposal before creating the workshop. */
  proposal: WorkshopProposal.optional(),
});
export type ImportCandidateRequest = z.infer<typeof ImportCandidateRequest>;

/* ------------------------------------------------------------------ outbox */

/** An approved answer waiting for the extension to post it into the meeting chat. */
export const OutboxItem = z.object({
  id: z.string(),
  sessionId: z.string(),
  alertId: z.string(),
  text: z.string().max(LIMITS.answerTextMax),
  createdAt: z.number(),
});
export type OutboxItem = z.infer<typeof OutboxItem>;

export const OutboxResponse = z.object({ items: z.array(OutboxItem) });
export type OutboxResponse = z.infer<typeof OutboxResponse>;

export const OutboxResultRequest = z.object({
  ok: z.boolean(),
  /** Machine-readable failure, e.g. no_chat_input, send_button_missing, not_capturing, timeout. */
  error: z.string().max(64).nullable().default(null),
  detail: z.string().max(200).default(''),
});
export type OutboxResultRequest = z.infer<typeof OutboxResultRequest>;
