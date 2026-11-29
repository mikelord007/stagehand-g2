import { z } from 'zod';
import { ContextSummary } from './calendar.js';
import {
  AgendaSection,
  Alert,
  ClientKind,
  IdentityQuality,
  LIMITS,
  MessageScope,
  PairedClient,
  SavedQuestion,
  SavedQuestionStatus,
  Session,
  SensitivitySettings,
  Workshop,
} from './schemas.js';

/* ------------------------------------------------------------------ auth */

/**
 * Accounts and devices. An *account* is one teacher (one Google identity, or a setup-code-only account on servers
 * without Google). Every signed-in app instance (phone WebView or browser) is an *app device* of the account with
 * full account rights; its token kind is `plugin` for historical reasons. The browser extension is an `extension`
 * device that can only ingest chat. Legacy `owner` tokens (setup code without a device) have the same rights as an
 * app device but no device row, so they cannot report glasses status.
 */

/** Legacy: setup code → owner token without a device row. Prefer `SetupCodeRequest`. */
export const OwnerLoginRequest = z.object({ code: z.string().trim().min(6).max(40) });
export const OwnerLoginResponse = z.object({ token: z.string(), ownerId: z.string(), expiresAt: z.number() });

/** Which sign-in buttons to show (GET /api/auth/methods, no auth). */
export const AuthMethodsResponse = z.object({
  /** Server has Google configured: "Sign in with Google" works. */
  google: z.boolean(),
  /** A setup code printed by the server (`npm run bootstrap` / startup log) can always be redeemed. */
  setupCode: z.literal(true),
});
export type AuthMethodsResponse = z.infer<typeof AuthMethodsResponse>;

/** What every successful app sign-in returns: a full-rights app-device token of the account. */
export const AppSignInResponse = z.object({
  token: z.string(),
  clientId: z.string(),
  kind: z.literal('plugin'),
  ownerId: z.string(),
  /** Google account email, if the account signs in with Google. */
  email: z.string().nullable(),
  /** The account's active workshop right now, if it has one. */
  workshopId: z.string().nullable(),
  workshopTitle: z.string().nullable(),
  expiresAt: z.number(),
});
export type AppSignInResponse = z.infer<typeof AppSignInResponse>;

/** POST /api/auth/setup-code (no auth, rate limited): redeem a setup code into an app-device token. */
export const SetupCodeRequest = z.object({
  code: z.string().trim().min(6).max(40),
  label: z.string().trim().min(1).max(80).optional(),
});
export type SetupCodeRequest = z.input<typeof SetupCodeRequest>;

/** POST /api/auth/google/start (no auth, rate limited). */
export const GoogleLoginStartRequest = z.object({ label: z.string().trim().min(1).max(80).optional() });
export type GoogleLoginStartRequest = z.input<typeof GoogleLoginStartRequest>;
export const GoogleLoginStartResponse = z.object({
  requestId: z.string(),
  /** Keep it in memory only; it is what lets this app instance (and nobody else) collect the token. */
  pollSecret: z.string(),
  /** Open in the system browser (not in an embedded WebView: Google blocks those). */
  authUrl: z.string(),
  expiresAt: z.number(),
});
export type GoogleLoginStartResponse = z.infer<typeof GoogleLoginStartResponse>;

/** POST /api/auth/google/poll (no auth, rate limited). Poll every ~2 s until the status is not `pending`. */
export const GoogleLoginPollRequest = z.object({ requestId: z.string().min(8).max(64), pollSecret: z.string().min(16).max(128) });
export type GoogleLoginPollRequest = z.infer<typeof GoogleLoginPollRequest>;
export const GoogleLoginPollResponse = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending') }),
  /** Returned exactly once; polling again answers HTTP 410 `consumed`. */
  AppSignInResponse.extend({ status: z.literal('approved') }),
  z.object({ status: z.literal('denied'), message: z.string() }),
  z.object({ status: z.literal('expired'), message: z.string() }),
]);
export type GoogleLoginPollResponse = z.infer<typeof GoogleLoginPollResponse>;

/** GET /api/me (any token). */
export const MeResponse = z.object({
  /** Token kind. `plugin` and `owner` are app tokens with full account rights; `extension` can only ingest. */
  kind: z.enum(['owner', 'plugin', 'extension']),
  /** `app` = full account rights (kind plugin or owner); `extension` = chat capture only. */
  role: z.enum(['app', 'extension']),
  ownerId: z.string(),
  /** The account's active workshop. */
  workshopId: z.string().nullable(),
  /** This device (null for legacy owner tokens). Compare with `PairedClient.id` to mark "this device". */
  clientId: z.string().nullable(),
  label: z.string().nullable(),
  /** Google account email if known. */
  email: z.string().nullable(),
});
export type MeResponse = z.infer<typeof MeResponse>;

export const CreatePairingCodeRequest = z.object({ kind: ClientKind });
export const CreatePairingCodeResponse = z.object({ code: z.string(), kind: ClientKind, expiresAt: z.number() });

export const PairRequest = z.object({
  code: z.string().trim().min(6).max(40),
  /** Shown in the device list; defaults to "Stagehand app" / "Browser extension". */
  label: z.string().trim().min(1).max(80).optional(),
  kind: ClientKind,
});
export const ActiveWorkshopResponse = z.object({ workshopId: z.string().nullable(), workshopTitle: z.string().nullable() });
export type ActiveWorkshopResponse = z.infer<typeof ActiveWorkshopResponse>;

export const PairResponse = z.object({
  token: z.string(),
  clientId: z.string(),
  kind: ClientKind,
  /** The workshop the device follows right now (devices are paired to the account, not to one workshop). */
  workshopId: z.string().nullable(),
  workshopTitle: z.string().nullable(),
  expiresAt: z.number(),
});
export type PairResponse = z.infer<typeof PairResponse>;

/* ------------------------------------------------------------- workshops */

export const WorkshopInput = z.object({
  title: z.string().trim().min(1).max(LIMITS.workshopTitleMax),
  totalDurationSec: z.number().int().min(60).max(12 * 3600),
  sections: z.array(AgendaSection).max(LIMITS.sectionsMax),
  settings: SensitivitySettings.partial().optional(),
});
export type WorkshopInput = z.infer<typeof WorkshopInput>;

export const WorkshopPatch = WorkshopInput.partial().extend({ expectedRevision: z.number().int().optional() });
export type WorkshopPatch = z.infer<typeof WorkshopPatch>;

/* --------------------------------------------------------------- ingest */

export const IngestMessage = z.object({
  sourceKey: z.string().min(1).max(200),
  nativeId: z.string().max(200).nullable(),
  platform: z.enum(['meet', 'zoom']),
  originalTimestamp: z.string().max(64).nullable(),
  /** Extension clock (ms). Server maps it using `sentAt`. */
  observedAt: z.number(),
  authorName: z.string().max(LIMITS.authorNameMax),
  authorId: z.string().max(200).nullable(),
  identityQuality: IdentityQuality,
  text: z.string().min(1).max(LIMITS.messageTextMax),
  scope: MessageScope,
});
export type IngestMessage = z.infer<typeof IngestMessage>;

export const IngestBatchRequest = z.object({
  captureId: z.string().min(8).max(64),
  /** Extension clock when the request was sent; used for clock-offset mapping. */
  sentAt: z.number(),
  messages: z.array(IngestMessage).min(1).max(LIMITS.batchMaxMessages),
});
export type IngestBatchRequest = z.infer<typeof IngestBatchRequest>;

export const IngestBatchResponse = z.object({
  accepted: z.number().int(),
  duplicates: z.number().int(),
  rejected: z.array(z.object({ sourceKey: z.string(), reason: z.string() })),
  sessionId: z.string(),
});
export type IngestBatchResponse = z.infer<typeof IngestBatchResponse>;

export const CaptureState = z.enum([
  'capturing',
  'no_chat_panel',
  'unsupported_layout',
  'not_in_meeting',
  'meeting_ended',
  'stopped',
]);
export type CaptureState = z.infer<typeof CaptureState>;

export const HeartbeatRequest = z.object({
  captureId: z.string().min(8).max(64),
  sentAt: z.number(),
  platform: z.enum(['meet', 'zoom']),
  state: CaptureState,
  detail: z.string().max(200).default(''),
  lastMessageObservedAt: z.number().nullable(),
  bufferedCount: z.number().int().min(0),
  droppedCount: z.number().int().min(0),
  skippedPrivate: z.number().int().min(0),
  skippedAmbiguous: z.number().int().min(0),
});
export type HeartbeatRequest = z.infer<typeof HeartbeatRequest>;

export const HeartbeatResponse = z.object({
  ok: z.literal(true),
  sessionId: z.string().nullable(),
  /** Approved answers waiting to be posted into the meeting chat (fetch them from /api/ingest/outbox). */
  outboxPending: z.number().int().min(0),
  /** The workshop chat is captured into right now (the owner's active workshop), or null if they have none. */
  workshopId: z.string().nullable(),
  workshopTitle: z.string().nullable(),
});
export type HeartbeatResponse = z.infer<typeof HeartbeatResponse>;

/* -------------------------------------------------------------- actions */

const base = { clientActionId: z.string().min(8).max(64) };
export const SessionAction = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('start') }),
  z.object({ ...base, type: z.literal('pause') }),
  z.object({ ...base, type: z.literal('resume') }),
  z.object({ ...base, type: z.literal('end') }),
  z.object({ ...base, type: z.literal('next_section') }),
  z.object({ ...base, type: z.literal('prev_section') }),
  z.object({ ...base, type: z.literal('go_to_section'), index: z.number().int().min(0) }),
  z.object({ ...base, type: z.literal('extend_section'), seconds: z.number().int().min(1).max(3600) }),
  z.object({ ...base, type: z.literal('extend_workshop'), seconds: z.number().int().min(1).max(14400) }),
  z.object({ ...base, type: z.literal('ack_alert'), alertId: z.string() }),
  z.object({ ...base, type: z.literal('dismiss_alert'), alertId: z.string() }),
  z.object({
    ...base,
    type: z.literal('save_question'),
    alertId: z.string().nullable(),
    text: z.string().trim().min(1).max(LIMITS.questionTextMax).nullable(),
  }),
  z.object({ ...base, type: z.literal('question_status'), questionId: z.string(), status: SavedQuestionStatus }),
  /** Ask Claude for a draft answer now (e.g. for a single question). */
  z.object({ ...base, type: z.literal('request_answer'), alertId: z.string() }),
  /** Approve the draft (optionally edited) — it is queued for the extension to post into the meeting chat. */
  z.object({ ...base, type: z.literal('approve_answer'), alertId: z.string(), text: z.string().trim().min(1).max(LIMITS.answerTextMax).optional() }),
  z.object({ ...base, type: z.literal('skip_answer'), alertId: z.string() }),
]);
export type SessionAction = z.infer<typeof SessionAction>;
export type SessionActionType = SessionAction['type'];

/** Every action; app devices (plugin-kind tokens) may perform all of them. Kept for older clients. */
export const PLUGIN_ALLOWED_ACTIONS: readonly SessionActionType[] = [
  'start', 'pause', 'resume', 'end', 'next_section', 'prev_section', 'go_to_section',
  'extend_section', 'extend_workshop', 'ack_alert', 'dismiss_alert', 'save_question', 'question_status',
  'request_answer', 'approve_answer', 'skip_answer',
];

/* ------------------------------------------------------------- snapshot */

export const AiStatus = z.object({
  mode: z.enum(['ai', 'fallback', 'disabled']),
  provider: z.string(),
  model: z.string().nullable(),
  reason: z.string().nullable(),
  lastSuccessAt: z.number().nullable(),
  lastErrorAt: z.number().nullable(),
  tokensUsed: z.number().int(),
  tokenBudget: z.number().int(),
  /** AI tokens the whole account used today (UTC) and its daily budget (0 = unlimited). */
  accountTokensUsed: z.number().int().optional(),
  accountTokenBudget: z.number().int().optional(),
});
export type AiStatus = z.infer<typeof AiStatus>;

export const CaptureStatus = z.object({
  clientId: z.string(),
  label: z.string(),
  platform: z.enum(['meet', 'zoom']),
  state: CaptureState,
  detail: z.string(),
  lastHeartbeatAt: z.number(),
  lastMessageObservedAt: z.number().nullable(),
  bufferedCount: z.number().int(),
  droppedCount: z.number().int(),
  skippedPrivate: z.number().int(),
  skippedAmbiguous: z.number().int(),
  stale: z.boolean(),
});
export type CaptureStatus = z.infer<typeof CaptureStatus>;

export const GlassesStatus = z.object({
  /** `sdk` = rendered through the Even bridge; `preview` = labelled browser preview only. */
  renderMode: z.enum(['sdk', 'preview']),
  bridge: z.boolean(),
  connectType: z.string().nullable(),
  model: z.string().nullable(),
  batteryLevel: z.number().nullable(),
  isWearing: z.boolean().nullable(),
  lastRenderAt: z.number().nullable(),
  lastRenderOk: z.boolean().nullable(),
  lastRenderedAlertId: z.string().nullable(),
});
export type GlassesStatus = z.infer<typeof GlassesStatus>;

export const PluginStatus = z.object({
  clientId: z.string(),
  label: z.string(),
  connected: z.boolean(),
  lastSeenAt: z.number().nullable(),
  glasses: GlassesStatus.nullable(),
});
export type PluginStatus = z.infer<typeof PluginStatus>;

export const Snapshot = z.object({
  serverNow: z.number(),
  /** Monotonic per session; increments on every state change. */
  seq: z.number().int(),
  workshop: Workshop,
  session: Session,
  alerts: z.array(Alert),
  focusAlertId: z.string().nullable(),
  savedQuestions: z.array(SavedQuestion),
  milestone: z.object({ key: z.string(), message: z.string(), at: z.number() }).nullable(),
  status: z.object({
    capture: z.array(CaptureStatus),
    ai: AiStatus,
    plugins: z.array(PluginStatus),
  }),
  messageCount: z.number().int(),
  /** Workshop context (calendar event, slides, links) used for answer drafts. */
  context: ContextSummary,
});
export type Snapshot = z.infer<typeof Snapshot>;

/* ------------------------------------------------------------ websocket */

export const ClientToServer = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), token: z.string().min(10).max(200), workshopId: z.string().max(64), clientTime: z.number() }),
  z.object({ type: z.literal('ping'), clientTime: z.number() }),
  z.object({ type: z.literal('client_status'), glasses: GlassesStatus }),
]);
export type ClientToServer = z.infer<typeof ClientToServer>;

export type ServerToClient =
  | { type: 'ready'; serverTime: number; clientTime: number; kind: 'owner' | 'plugin' }
  | { type: 'snapshot'; snapshot: Snapshot }
  | { type: 'pong'; clientTime: number; serverTime: number }
  /** The account has no workshop yet (or the followed one was deleted); a snapshot follows once one exists. */
  | { type: 'no_workshop'; message: string }
  | { type: 'error'; code: string; message: string };

export const ApiError = z.object({ error: z.string(), message: z.string() });
export type ApiError = z.infer<typeof ApiError>;

export const WorkshopSummary = z.object({
  workshop: Workshop,
  currentSession: Session.nullable(),
  clients: z.array(PairedClient),
});
export type WorkshopSummary = z.infer<typeof WorkshopSummary>;

