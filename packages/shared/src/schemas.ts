import { z } from 'zod';

/**
 * Domain schemas shared by the server, the hub (phone/desktop/glasses) and the
 * browser extension. Every persisted entity carries a stable id, its session or
 * workshop scope, timestamps (epoch milliseconds, server clock unless noted),
 * and a `revision` that increments on every mutation.
 */

export const LIMITS = {
  messageTextMax: 2000,
  authorNameMax: 120,
  batchMaxMessages: 100,
  ingestBodyMaxBytes: 256 * 1024,
  sectionsMax: 30,
  remindersMax: 12,
  /** One line on the glasses. */
  reminderTextMax: 44,
  sectionTitleMax: 60,
  cueMax: 80,
  workshopTitleMax: 100,
  questionTextMax: 500,
  evidencePerAlertMax: 12,
  /** Chat retention bound per session (oldest messages are pruned beyond this). */
  messagesPerSessionMax: 5000,
  /** Chat answer posted into the meeting (Meet/Zoom chat inputs accept more, but answers stay short). */
  answerTextMax: 500,
  /** Answer preview on the glasses (two 44-char lines). */
  answerGlassesMax: 88,
} as const;

export const Platform = z.enum(['meet', 'zoom']);
export type Platform = z.infer<typeof Platform>;

/**
 * How trustworthy the author identifier is.
 * - `platform_id`: a per-participant id exposed by the meeting DOM.
 * - `display_name`: only the visible display name (two people can share one,
 *   and one person can rename themselves) — counts are "distinct names".
 * - `unknown`: no author could be determined; never counted as a distinct author.
 */
export const IdentityQuality = z.enum(['platform_id', 'display_name', 'unknown']);
export type IdentityQuality = z.infer<typeof IdentityQuality>;

/** Only `everyone` messages are ever forwarded by the extension. */
export const MessageScope = z.enum(['everyone', 'private', 'ambiguous']);
export type MessageScope = z.infer<typeof MessageScope>;

export const AgendaSection = z.object({
  id: z.string().min(1).max(64),
  title: z.string().trim().min(1).max(LIMITS.sectionTitleMax),
  plannedSec: z.number().int().min(30).max(8 * 3600),
  cue: z.string().trim().max(LIMITS.cueMax).default(''),
});
export type AgendaSection = z.infer<typeof AgendaSection>;

export const AlertCategory = z.enum([
  'session_problem',
  'shared_blocker',
  'repeated_question',
  'question',
]);
export type AlertCategory = z.infer<typeof AlertCategory>;

/** Finer classification for a single message (superset used by rules + AI). */
export const MessageClass = z.enum([
  'audio_problem',
  'video_problem',
  'screen_problem',
  'blocker',
  'question',
  'recovery',
  'agreement',
  'chatter',
]);
export type MessageClass = z.infer<typeof MessageClass>;

/** A private note to the teacher, shown on the glasses at a time counted from the start (pauses excluded). */
export const Reminder = z.object({
  id: z.string().min(1).max(40),
  text: z.string().trim().min(1).max(LIMITS.reminderTextMax),
  atSec: z.number().int().min(0).max(12 * 3600),
});
export type Reminder = z.infer<typeof Reminder>;
/** How long a reminder stays on the glasses once its time comes. */
export const REMINDER_SHOW_SEC = 20;

export const SensitivitySettings = z.object({
  sessionProblemMinAuthors: z.number().int().min(1).max(20).default(2),
  sessionProblemWindowSec: z.number().int().min(10).max(600).default(45),
  blockerMinAuthors: z.number().int().min(2).max(50).default(3),
  blockerWindowSec: z.number().int().min(10).max(1800).default(45),
  repeatedQuestionMinAuthors: z.number().int().min(2).max(50).default(2),
  repeatedQuestionWindowSec: z.number().int().min(30).max(3600).default(300),
  /** After acknowledging, a cluster needs this long + new evidence to re-alert. */
  ackCooldownSec: z.number().int().min(0).max(3600).default(120),
  dismissCooldownSec: z.number().int().min(0).max(7200).default(300),
  /** Show single ordinary questions on the glasses (otherwise phone/desktop only). */
  ordinaryQuestionsOnGlasses: z.boolean().default(false),
  aiEnabled: z.boolean().default(true),
  /**
   * Draft answers (from the workshop's calendar event, slides and links) for repeated questions and shared
   * blockers. A draft is only posted into the meeting chat after the teacher approves it.
   */
  draftAnswers: z.boolean().default(true),
  /** Private reminders for the teacher (see {@link Reminder}). */
  reminders: z.array(Reminder).max(LIMITS.remindersMax).default([]),
});
export type SensitivitySettings = z.infer<typeof SensitivitySettings>;
export const DEFAULT_SETTINGS: SensitivitySettings = SensitivitySettings.parse({});

export const Workshop = z.object({
  id: z.string(),
  ownerId: z.string(),
  title: z.string().min(1).max(LIMITS.workshopTitleMax),
  totalDurationSec: z.number().int().min(60).max(12 * 3600),
  sections: z.array(AgendaSection).max(LIMITS.sectionsMax),
  settings: SensitivitySettings,
  /** Set when the workshop was imported from a Google Calendar event. */
  calendar: z
    .object({
      eventId: z.string(),
      startsAt: z.number(),
      endsAt: z.number(),
      meetingUrl: z.string().nullable(),
      htmlLink: z.string().nullable(),
    })
    .nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  revision: z.number().int(),
});
export type Workshop = z.infer<typeof Workshop>;

export const SessionStatus = z.enum(['ready', 'running', 'paused', 'ended']);
export type SessionStatus = z.infer<typeof SessionStatus>;

export const PauseInterval = z.object({ start: z.number(), end: z.number().nullable() });
export type PauseInterval = z.infer<typeof PauseInterval>;

/** One entry per section visit; `atActiveMs` is active (unpaused) elapsed time when entered. */
export const SectionEntry = z.object({ index: z.number().int().min(0), atActiveMs: z.number().min(0) });
export type SectionEntry = z.infer<typeof SectionEntry>;

/**
 * Authoritative timer state. Everything displayed is derived from these
 * timestamps by `computeTimer` — there is no decrementing counter anywhere.
 */
export const TimerState = z.object({
  startedAt: z.number().nullable(),
  endedAt: z.number().nullable(),
  pauses: z.array(PauseInterval),
  /** Explicit extension of the whole workshop deadline (never implied by section extensions). */
  workshopExtensionSec: z.number().int().min(0),
  /** Explicit per-section extensions, keyed by section id. */
  sectionExtensionsSec: z.record(z.string(), z.number().int().min(0)),
  currentSectionIndex: z.number().int().min(0),
  sectionLog: z.array(SectionEntry),
  /** Milestone keys already announced, so warnings never repeat. */
  firedMilestones: z.array(z.string()),
});
export type TimerState = z.infer<typeof TimerState>;

export const Session = z.object({
  id: z.string(),
  workshopId: z.string(),
  ownerId: z.string(),
  status: SessionStatus,
  timer: TimerState,
  createdAt: z.number(),
  updatedAt: z.number(),
  revision: z.number().int(),
});
export type Session = z.infer<typeof Session>;

export const ClientKind = z.enum(['extension', 'plugin']);
export type ClientKind = z.infer<typeof ClientKind>;

export const PairedClient = z.object({
  id: z.string(),
  ownerId: z.string(),
  kind: ClientKind,
  label: z.string().max(80),
  createdAt: z.number(),
  lastSeenAt: z.number().nullable(),
  revokedAt: z.number().nullable(),
  expiresAt: z.number(),
});
export type PairedClient = z.infer<typeof PairedClient>;

export const ChatMessage = z.object({
  id: z.string(),
  sessionId: z.string(),
  platform: Platform,
  /** Platform-native id when the DOM exposes one; otherwise null. */
  nativeId: z.string().nullable(),
  /** Stable dedupe key (native id or structural fingerprint) computed by the adapter. */
  sourceKey: z.string(),
  /** Timestamp label/epoch shown by the platform, if any (platform clock). */
  originalTimestamp: z.string().nullable(),
  /** When the extension first observed the message, mapped onto the server clock. */
  observedAt: z.number(),
  receivedAt: z.number(),
  authorKey: z.string(),
  authorName: z.string(),
  identityQuality: IdentityQuality,
  text: z.string(),
  scope: MessageScope,
  classification: MessageClass.nullable(),
  classifiedBy: z.enum(['rules', 'ai', 'fallback']).nullable(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

export const AlertStatus = z.enum(['open', 'acknowledged', 'dismissed', 'resolved']);
export type AlertStatus = z.infer<typeof AlertStatus>;

export const EvidenceMessage = z.object({
  id: z.string(),
  authorName: z.string(),
  text: z.string(),
  observedAt: z.number(),
  isRecovery: z.boolean(),
});
export type EvidenceMessage = z.infer<typeof EvidenceMessage>;

/**
 * A suggested answer for an alert, drafted by Claude from the workshop context. Lifecycle:
 * drafting → ready | no_answer | failed; ready → (teacher approves) posting → posted | post_failed; ready → skipped.
 */
export const AnswerDraftStatus = z.enum(['drafting', 'ready', 'no_answer', 'failed', 'skipped', 'posting', 'posted', 'post_failed']);
export type AnswerDraftStatus = z.infer<typeof AnswerDraftStatus>;
export const AnswerDraft = z.object({
  status: AnswerDraftStatus,
  /** Full answer for the meeting chat (what gets posted). Null until drafted. */
  text: z.string().max(LIMITS.answerTextMax).nullable(),
  /** Short version for the glasses. */
  glassesText: z.string().max(LIMITS.answerGlassesMax).nullable(),
  /** Titles of the context sources the draft relied on. */
  sources: z.array(z.string().max(120)).max(5),
  /** Why there is no draft / why posting failed. */
  reason: z.string().max(200).nullable(),
  /** True when the teacher edited the text before approving. */
  edited: z.boolean(),
  outboxId: z.string().nullable(),
  updatedAt: z.number(),
});
export type AnswerDraft = z.infer<typeof AnswerDraft>;

export const Alert = z.object({
  id: z.string(),
  sessionId: z.string(),
  clusterId: z.string(),
  category: AlertCategory,
  /** e.g. audio / video / screen / a blocker topic label. */
  topic: z.string(),
  severity: z.number().int().min(0).max(3),
  title: z.string().max(60),
  body: z.string().max(200),
  supportingMessageIds: z.array(z.string()),
  evidence: z.array(EvidenceMessage),
  /** Distinct authors, computed in code. Null when identities are unreliable/unknown. */
  distinctAuthorCount: z.number().int().nullable(),
  identityNote: z.string().nullable(),
  recoveredAuthorCount: z.number().int(),
  firstObservedAt: z.number(),
  lastObservedAt: z.number(),
  raisedAt: z.number(),
  status: AlertStatus,
  statusChangedAt: z.number().nullable(),
  recurrence: z.number().int().min(0),
  classifiedBy: z.enum(['rules', 'ai', 'fallback']),
  /** Suggested answer (repeated questions / shared blockers with workshop context only). */
  answer: AnswerDraft.nullable(),
  /** Capture→alert latency of the message that made the alert fire (ms). */
  latencyMs: z.number().nullable(),
  revision: z.number().int(),
});
export type Alert = z.infer<typeof Alert>;

export const SavedQuestionStatus = z.enum(['open', 'answered', 'deferred']);
export type SavedQuestionStatus = z.infer<typeof SavedQuestionStatus>;

export const SavedQuestion = z.object({
  id: z.string(),
  sessionId: z.string(),
  text: z.string().max(LIMITS.questionTextMax),
  sourceAlertId: z.string().nullable(),
  evidence: z.array(EvidenceMessage),
  status: SavedQuestionStatus,
  createdAt: z.number(),
  updatedAt: z.number(),
  revision: z.number().int(),
});
export type SavedQuestion = z.infer<typeof SavedQuestion>;

export const SessionEventType = z.enum([
  'session_started',
  'session_paused',
  'session_resumed',
  'session_ended',
  'section_changed',
  'time_extended',
  'milestone',
  'alert_raised',
  'alert_updated',
  'alert_acknowledged',
  'alert_dismissed',
  'question_saved',
  'question_status',
  'ai_status',
  'capture_status',
  'data_deleted',
  'answer_requested',
  'answer_approved',
  'answer_skipped',
]);
export type SessionEventType = z.infer<typeof SessionEventType>;

export const SessionEvent = z.object({
  id: z.string(),
  sessionId: z.string(),
  seq: z.number().int(),
  type: SessionEventType,
  at: z.number(),
  data: z.record(z.string(), z.unknown()),
});
export type SessionEvent = z.infer<typeof SessionEvent>;
