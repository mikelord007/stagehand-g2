# Stagehand server API (v1)

All request/response bodies are JSON and are validated with the zod schemas in
`packages/shared/src/api.ts` / `schemas.ts` / `calendar.ts`. Errors: `{ "error": "<code>", "message": "..." }`
with an appropriate HTTP status (400 invalid, 401 unauthenticated, 403 forbidden, 404, 409 conflict, 410 gone,
413 too large, 429 rate limited, 503 unavailable).

Authentication is `Authorization: Bearer <token>`. Tokens are random 256-bit values, stored hashed.

## Accounts, devices and tokens

An **account** is one teacher: one Google identity (Google's stable subject id), or the local account of a server
without Google sign-in. Accounts are fully isolated: no token reads, lists, changes or subscribes to anything of
another account (workshops, runs, chat, materials, calendar, Google connection, devices, codes, outbox). Ids of
other accounts' data answer exactly like ids that do not exist (404; WebSocket close 4403).

Every signed-in app instance (the phone WebView in the Even app, or a browser) is an **app device** of its account
with **full account rights**. There is no separate dashboard role.

| Token kind | `role` in `/api/me` | How obtained | Can do |
| --- | --- | --- | --- |
| `plugin` (app device) | `app` | Sign in with Google · setup code · "add another device" code | everything in its own account; reports glasses status |
| `owner` (legacy) | `app` | `POST /api/auth/owner-login` (setup code, older clients) | same rights as an app device, but has no device row (`clientId: null`), so it cannot report glasses status |
| `extension` | `extension` | `POST /api/pair` with an extension pairing code | ingest chat, heartbeat, read/confirm the answer outbox — nothing else |

The kind is called `plugin` for historical reasons; tokens issued before accounts existed keep working unchanged.

Devices belong to the account, not to one workshop. The account's *active workshop* is the most recently started run
that is running or paused; otherwise the workshop last created, imported or selected (`POST /api/active-workshop`);
otherwise the newest workshop. It is resolved on every request, so the extension and following sockets switch
without re-pairing.

A session id alone never grants access.

## Health / meta

- `GET /api/health` → `{ ok: true, version, time, ai: { mode, provider, model } }` (no auth)

## Signing in (no auth; rate limited per IP)

- `GET /api/auth/methods` → `AuthMethodsResponse { google: boolean, setupCode: true }` — which buttons to show.
  `google` is true when the server has `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.

Every successful sign-in returns an `AppSignInResponse`:

```json
{ "token": "shp_…", "clientId": "cli_…", "kind": "plugin", "ownerId": "own_…", "email": "you@example.com",
  "workshopId": "wks_…", "workshopTitle": "…", "expiresAt": 1800000000000 }
```

`email` is null for setup-code accounts; `workshopId` / `workshopTitle` are null while the account has no workshop.

### Sign in with Google (account + calendar in one step)

Google refuses OAuth inside embedded WebViews, so the consent happens in the system browser and the app collects the
result by polling:

1. `POST /api/auth/google/start` `{ label?: string }` → `{ requestId, pollSecret, authUrl, expiresAt }`
   (10 requests / minute / IP; 503 `google_not_configured` without a Google client). The request lives 10 minutes.
   Keep `pollSecret` in memory only.
2. Open `authUrl` in the **system browser**. It is Google's consent screen (authorization code + PKCE,
   `access_type=offline`, `prompt=consent`, scopes `openid email calendar.events.readonly drive.readonly`).
   Google redirects to `GET /api/google/callback`, which finds or creates the account of the Google identity,
   stores the Google tokens for it (so Calendar is connected), starts a first calendar scan and shows
   "Signed in. Return to Stagehand."
3. `POST /api/auth/google/poll` `{ requestId, pollSecret }` every ~2 s (120 / minute / IP) →
   - `{ "status": "pending" }` — keep polling
   - `{ "status": "approved", …AppSignInResponse }` — **exactly once**; store the token
   - `{ "status": "denied", "message" }` — declined at Google, Google error, or the email is not allowed
   - `{ "status": "expired", "message" }` — more than 10 minutes since start
   - HTTP 410 `consumed` — the token was already collected
   - HTTP 401 `invalid_login_request` — unknown request **or** wrong secret (same answer; nothing is revealed)

Which account: a Google identity that signed in before gets its account. Otherwise, if exactly one account without a
Google identity has a connected Google Calendar with the same (verified) email, that account is claimed — existing
workshops and devices stay. Otherwise a new, empty account is created. With `STAGEHAND_ALLOWED_EMAILS` set, other
emails are refused. Signing in on a new device never signs other devices out. If Calendar/Drive access was not
granted the sign-in still succeeds and `GoogleStatus.connected` is false (use `POST /api/google/connect`).

### Setup code (servers without Google, or as a fallback)

`npm run bootstrap` prints a single-use code valid 15 minutes (`-- --email you@example.com` targets a Google
account). On startup, if Google is not configured and nobody is signed in, the server logs one such code.

- `POST /api/auth/setup-code` `{ code, label? }` → `AppSignInResponse` (10 attempts / minute / IP;
  401 `invalid_code` / `code_used` / `code_expired`)
- `POST /api/auth/owner-login` `{ code }` → `{ token, ownerId, expiresAt }` — legacy: same code, returns an `owner`
  token without a device

### Add another device

- `POST /api/pairing-codes` `{ kind: 'plugin' }` (any app token) → `{ code, kind, expiresAt }` — 10 minutes, single use
- on the new phone/browser: `POST /api/pair` `{ code, kind: 'plugin', label? }` → `PairResponse`
  `{ token, clientId, kind, workshopId, workshopTitle, expiresAt }` — a full-rights app device of the **same** account
  (10 attempts / minute / IP; 401 `invalid_code` / `code_used` / `code_expired` / `wrong_kind`). `label` defaults to
  "Stagehand app".

### Session

- `GET /api/me` (any token) → `MeResponse { kind, role: 'app'|'extension', ownerId, workshopId|null, clientId|null,
  label|null, email|null }` — `workshopId` is the active workshop; `clientId` identifies this device in `/api/clients`
- `POST /api/auth/logout` (app token) → signs out **this** device only (its sockets close with 4401)

## Workshops (app token)

- `GET /api/workshops` → `WorkshopSummary[]` — all workshops of the account
- `POST /api/workshops` `WorkshopInput` → `WorkshopSummary` (also creates the first session in `ready`; becomes active)
- `GET /api/workshops/:wid` → `WorkshopSummary`
- `PATCH /api/workshops/:wid` `WorkshopPatch` → `WorkshopSummary` (409 `revision_conflict` if `expectedRevision` is stale)
- `DELETE /api/workshops/:wid` → deletes the workshop with its runs, messages, alerts and questions (devices stay)
- `POST /api/workshops/:wid/sessions` → creates a new `ready` session (new run); the previous non-ended one is ended
- `GET /api/active-workshop` (any token) / `POST /api/active-workshop` `{ workshopId }` (app token) →
  `{ workshopId|null, workshopTitle|null }` — selecting a workshop on any app device moves every following device

## Devices (app token)

- `POST /api/pairing-codes` `{ kind: 'extension' | 'plugin' }` → `{ code, kind, expiresAt }` (10 min, single use)
- `POST /api/pair` `{ code, kind, label? }` → `PairResponse` (no auth, rate limited) — `label` defaults to
  "Browser extension" / "Stagehand app"
- `GET /api/clients` → `PairedClient[]` (all devices of the account, incl. revoked ones)
- `POST /api/clients/:cid/revoke` → `{ ok: true }` — the device's token fails immediately on HTTP and its open
  sockets are closed
- `POST /api/workshops/:wid/pairing-codes`, `GET /api/workshops/:wid/clients` — older aliases of the account routes

## Sessions (app token)

- `GET /api/sessions/:sid/snapshot` → `Snapshot`
- `POST /api/sessions/:sid/actions` `SessionAction` → `{ ok: true, duplicate: boolean, snapshot: Snapshot }`
  - idempotent by `clientActionId` (replaying the same id returns `duplicate: true` and does nothing)
  - errors: 409 with codes like `not_running`, `already_started`, `bad_section`, 404 `alert_not_found`
- `GET /api/sessions/:sid/messages?limit=200` → `ChatMessage[]` (most recent first, bounded)
- `DELETE /api/sessions/:sid/messages` → deletes chat messages + alert evidence for the session
- `GET /api/sessions/:sid/export` → `{ unresolvedQuestions: SavedQuestion[], markdown: string }`
- `GET /api/sessions/:sid/metrics` → latency stats `{ captureToAlert: {count,p50,p95,max}, alertToRender…: {...} }`

`snapshot.status.ai` carries the per-session budget (`tokensUsed` / `tokenBudget`) and the account's daily budget
(`accountTokensUsed` / `accountTokenBudget`, 0 = unlimited). When either is spent, `mode` is `fallback` and `reason`
says which.

## Ingestion (extension token)

- `POST /api/ingest/batch` `IngestBatchRequest` → `IngestBatchResponse`
  - body limit 256 KiB, ≤100 messages; dedupes on `(sessionId, sourceKey)`
  - only `scope: 'everyone'` messages are stored; others are rejected with a reason
  - always goes into the active workshop of the extension's **own** account;
    409 `no_active_session` if there is none (the extension keeps buffering)
- `POST /api/ingest/heartbeat` `HeartbeatRequest` → `HeartbeatResponse { ok: true, sessionId|null, outboxPending, workshopId|null, workshopTitle|null }`
- `GET /api/ingest/outbox?waitMs=0..25000` → `{ items: OutboxItem[] }` — answers the teacher **approved**, for the
  extension to post into the meeting chat. Long-poll; returned items are leased for 60 s; an item not confirmed after
  3 leases fails (`timeout`). Items of a run that has ended fail with `session_ended` and are never handed out.
- `POST /api/ingest/outbox/:id/result` `OutboxResultRequest { ok, error, detail }` → `{ ok: true }` (404 for an id of
  another account)

## Google Calendar (app token)

- `GET /api/google/status` → `GoogleStatus { configured, connected, email, scopes, lastSyncAt, lastError,
  redirectUri, redirectReachable }`. `redirectReachable` says whether Google will accept the server's redirect URI
  (derived from `STAGEHAND_PUBLIC_URL`): `localhost` (works only in a browser on the server's own computer),
  `public_https` (works from any phone/browser), `unsupported` (e.g. `http://192.168.1.4:8787` — connecting cannot
  work until the server has a public HTTPS URL).
- `POST /api/google/connect` → `{ authUrl }` — connect (or reconnect) Calendar/Drive for the signed-in account;
  same OAuth parameters as sign-in. Open in the system browser. State is single use, 10 minutes.
- `GET /api/google/callback?state&code` — browser redirect target for both flows (no bearer token). The stored
  state row decides the flow and whom it is for: a calendar-connect state stores tokens for the account that asked
  and never signs anyone in; a sign-in state approves its own login request and never touches another account.
  Returns a small HTML page.
- `POST /api/google/disconnect` → revokes the refresh token at Google (best effort) and deletes it. Signing in with
  Google keeps working.
- `GET /api/calendar/candidates` → `CalendarCandidate[]`
- `POST /api/calendar/scan` → `CalendarScanResponse { candidates, scannedEvents, ai: 'used'|'unavailable', aiReason }`
  — reads the next `STAGEHAND_CALENDAR_DAYS` of the primary calendar (timed events, 15 min–12 h, not
  declined/cancelled). Claude marks the workshops the teacher runs (`suggested` / `not_workshop`), and for
  suggestions reads the materials and proposes an agenda. Changed events are re-analysed; imported and ignored
  events keep their state. With no AI key or a spent daily budget, events are listed as `pending` and `aiReason`
  explains why.
- `POST /api/calendar/candidates/:eventId/import` `{ proposal? }` → `WorkshopSummary` (201). Creates the workshop with
  `workshop.calendar` set and moves the event's materials into its context. 409 if already imported.
- `POST /api/calendar/candidates/:eventId/ignore` → `{ ok: true }`

## Workshop materials (app token)

- `GET /api/workshops/:wid/context` → `WorkshopContext { status, sources, brief, error, updatedAt }`
- `POST /api/workshops/:wid/context/sources` `{kind:'link', url}` | `{kind:'note', title, text}` →
  `WorkshopContext`. Google Docs/Slides/Sheets/Drive links are read through Drive (needs Google connected); other links
  through the guarded web fetcher (http/https on 80/443 only, public addresses only, ≤ 4 MB, ≤ 3 redirects).
- `DELETE /api/workshops/:wid/context/sources/:sourceId` → `WorkshopContext`
- `POST /api/workshops/:wid/context/rebuild` → `WorkshopContext` (status `building`; re-fetches links and
  rewrites Claude's brief in the background; `snapshot.context` updates when done)

Answer drafts appear on alerts as `alert.answer` (see `AnswerDraft` in `packages/shared/src/schemas.ts`). Session
actions: `request_answer {alertId}`, `approve_answer {alertId, text?}` (queues the text for the extension and
acknowledges the alert), `skip_answer {alertId}`.

## Live stream

`GET /ws` (WebSocket). First client frame must be within 5 s:

```json
{ "type": "hello", "token": "<app token>", "workshopId": "", "clientTime": 1700000000000 }
```

- `workshopId: ""` — **follow** the account's active workshop: the socket starts receiving another workshop's
  snapshots when the active workshop changes (a run starts, a workshop is created/imported/selected), or
  `{type:'no_workshop'}` while the account has none.
- `workshopId: "<wid>"` — that workshop of the account, and only that one (close 4403 if it is not the account's).

Server replies `{ "type": "ready", serverTime, clientTime, kind }` then `{ "type": "snapshot", snapshot }`, and a new
full snapshot after every change (coalesced, ≤ 5/s) plus every 15 s. Snapshots are authoritative; clients replace
their state wholesale, so missed frames never matter. Clients may send `{type:'ping', clientTime}` (→ `pong`, used for
clock offset) and app devices send `{type:'client_status', glasses: GlassesStatus}` to report what the glasses
actually rendered (shown in `snapshot.status.plugins`). Invalid, expired, revoked or extension tokens →
`{type:'error'}` and close code 4401; authorization is re-checked on every push.
