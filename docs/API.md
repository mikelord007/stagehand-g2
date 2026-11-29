# Stagehand server API (v1)

All request/response bodies are JSON and are validated with the zod schemas in
`packages/shared/src/api.ts` / `schemas.ts`. Errors: `{ "error": "<code>", "message": "..." }`
with an appropriate HTTP status (400 invalid, 401 unauthenticated, 403 forbidden, 404, 409 conflict,
413 too large, 429 rate limited, 503 unavailable).

Authentication is `Authorization: Bearer <token>`. Tokens are random 256-bit values, stored hashed.

| Token kind | How obtained | Can do |
| --- | --- | --- |
| owner | `POST /api/auth/owner-login` with a single-use login code printed by `npm run bootstrap` (server CLI) | everything for the owner's workshops |
| plugin | `POST /api/pair` with a pairing code of kind `plugin` | read the owner's **active** workshop + its sessions, perform `SessionAction`s, edit its agenda/settings |
| extension | `POST /api/pair` with a pairing code of kind `extension` | ingest + heartbeat into the owner's **active** workshop only |

Devices are paired **once to the account**. The *active workshop* is the most recently started run that is running or
paused; otherwise the workshop the owner last created, imported or selected (`POST /api/active-workshop`); otherwise
their newest workshop. It is resolved on every request, so devices follow without re-pairing.

A session id alone never grants access.

## Health / meta

- `GET /api/health` → `{ ok: true, version, time, ai: { mode, provider, model } }` (no auth)

## Owner auth

- `POST /api/auth/owner-login` `{ code }` → `{ token, ownerId, expiresAt }` (rate limited)
- `GET /api/me` → `{ kind: 'owner'|'plugin'|'extension', ownerId, workshopId|null, clientId|null }` (any token)
- `POST /api/auth/logout` → revokes the presented owner token

## Workshops (owner; plugin may GET/PATCH its own workshop)

- `GET /api/workshops` → `WorkshopSummary[]` (owner) — plugin gets a 1-element array for its workshop
- `POST /api/workshops` `WorkshopInput` → `WorkshopSummary` (also creates the first session in `ready`)
- `GET /api/workshops/:wid` → `WorkshopSummary`
- `PATCH /api/workshops/:wid` `WorkshopPatch` → `WorkshopSummary` (409 `revision_conflict` if `expectedRevision` is stale)
- `DELETE /api/workshops/:wid` (owner) → deletes workshop, sessions, messages, alerts, questions, clients
- `POST /api/workshops/:wid/sessions` (owner or plugin) → creates a new `ready` session (new run); previous non-ended session is ended
- `POST /api/pairing-codes` `{ kind }` (owner) → `{ code, kind, expiresAt }` (10 min, single use, account-level)
- `GET /api/clients` (owner) → `PairedClient[]` (all devices of the account)
- `GET /api/active-workshop` (any token) / `POST /api/active-workshop` `{ workshopId }` (owner) → `{ workshopId|null, workshopTitle|null }`
- `POST /api/workshops/:wid/pairing-codes`, `GET /api/workshops/:wid/clients` — older aliases of the two account routes
- `POST /api/clients/:cid/revoke` (owner) → `{ ok: true }` — revoked tokens fail immediately on HTTP and open sockets are closed

## Pairing (no auth, rate limited per IP)

- `POST /api/pair` `{ code, label, kind }` → `PairResponse` — code must match `kind`, be unexpired and unused.

## Sessions

- `GET /api/sessions/:sid/snapshot` (owner or plugin of that workshop) → `Snapshot`
- `POST /api/sessions/:sid/actions` `SessionAction` → `{ ok: true, duplicate: boolean, snapshot: Snapshot }`
  - idempotent by `clientActionId` (replaying the same id returns `duplicate: true` and does nothing)
  - errors: 409 with codes like `not_running`, `already_started`, `bad_section`, 404 `alert_not_found`
- `GET /api/sessions/:sid/messages?limit=200` (owner or plugin) → `ChatMessage[]` (most recent first, bounded)
- `DELETE /api/sessions/:sid/messages` (owner) → deletes chat messages + alerts evidence for the session
- `GET /api/sessions/:sid/export` (owner or plugin) → `{ unresolvedQuestions: SavedQuestion[], markdown: string }`
- `GET /api/sessions/:sid/metrics` (owner) → latency stats `{ captureToAlert: {count,p50,p95,max}, alertToRender: {...} }`

## Ingestion (extension token)

- `POST /api/ingest/batch` `IngestBatchRequest` → `IngestBatchResponse`
  - body limit 256 KiB, ≤100 messages; dedupes on `(sessionId, sourceKey)`
  - only `scope: 'everyone'` messages are stored; others are rejected with a reason
  - 409 `no_active_session` if the workshop has no non-ended session (extension keeps buffering)
- `POST /api/ingest/heartbeat` `HeartbeatRequest` → `HeartbeatResponse { ok: true, sessionId|null, outboxPending }`
- `GET /api/ingest/outbox?waitMs=0..25000` → `{ items: OutboxItem[] }` — answers the teacher **approved**, for the
  extension to post into the meeting chat. Long-poll; returned items are leased for 60 s; an item not confirmed after
  3 leases fails (`timeout`). Items of a run that has ended fail with `session_ended` and are never handed out.
- `POST /api/ingest/outbox/:id/result` `OutboxResultRequest { ok, error, detail }` → `{ ok: true }` (404 for an id of
  another workshop)

## Google Calendar (owner)

- `GET /api/google/status` → `GoogleStatus { configured, connected, email, scopes, lastSyncAt, lastError, redirectUri }`
- `POST /api/google/connect` → `{ authUrl }` — OAuth 2.0 authorization code + PKCE, `access_type=offline`, scopes
  `openid email calendar.events.readonly drive.readonly`. State is single use, 10 minutes.
- `GET /api/google/callback?state&code` — browser redirect target; exchanges the code, stores the tokens encrypted
  (AES-256-GCM), starts a first scan, returns a small HTML page.
- `POST /api/google/disconnect` → revokes the refresh token at Google (best effort) and deletes it.
- `GET /api/calendar/candidates` → `CalendarCandidate[]`
- `POST /api/calendar/scan` → `CalendarScanResponse` — reads the next `STAGEHAND_CALENDAR_DAYS` of the primary
  calendar (timed events, 15 min–12 h, not declined/cancelled). Claude marks the workshops the owner teaches
  (`suggested` / `not_workshop`), and for suggestions reads the materials and proposes an agenda. Changed events are
  re-analysed; imported and ignored events keep their state.
- `POST /api/calendar/candidates/:eventId/import` `{ proposal? }` → `WorkshopSummary` (201). Creates the workshop with
  `workshop.calendar` set and moves the event's materials into its context. 409 if already imported.
- `POST /api/calendar/candidates/:eventId/ignore` → `{ ok: true }`

## Workshop materials (context)

- `GET /api/workshops/:wid/context` (owner or plugin) → `WorkshopContext { status, sources, brief, error, updatedAt }`
- `POST /api/workshops/:wid/context/sources` (owner) `{kind:'link', url}` | `{kind:'note', title, text}` →
  `WorkshopContext`. Google Docs/Slides/Sheets/Drive links are read through Drive (needs Google connected); other links
  through the guarded web fetcher (http/https on 80/443 only, public addresses only, ≤ 4 MB, ≤ 3 redirects).
- `DELETE /api/workshops/:wid/context/sources/:sourceId` (owner) → `WorkshopContext`
- `POST /api/workshops/:wid/context/rebuild` (owner) → `WorkshopContext` (status `building`; re-fetches links and
  rewrites Claude's brief in the background; `snapshot.context` updates when done)

Answer drafts appear on alerts as `alert.answer` (see `AnswerDraft` in `packages/shared/src/schemas.ts`). Session
actions: `request_answer {alertId}`, `approve_answer {alertId, text?}` (queues the text for the extension and
acknowledges the alert), `skip_answer {alertId}`; plugins may use all three.

## Live stream

`GET /ws` (WebSocket). First client frame must be within 5 s:

```json
{ "type": "hello", "token": "<owner or plugin token>", "workshopId": "<wid>", "clientTime": 1700000000000 }
```

Server replies `{ "type": "ready", serverTime, clientTime, kind }` then `{ "type": "snapshot", snapshot }`, and a new
full snapshot after every change (coalesced, ≤ 5/s) plus every 15 s. Snapshots are authoritative; clients replace
their state wholesale, so missed frames never matter. Clients may send `{type:'ping', clientTime}` (→ `pong`, used for
clock offset) and plugins send `{type:'client_status', glasses: GlassesStatus}` to report what the glasses actually
rendered. Unauthorized/invalid hello → `{type:'error'}` and close code 4401/4403. A plugin's `hello.workshopId` is
ignored: it receives the active workshop and simply starts receiving another workshop's snapshots when the active
workshop changes, or `{type:'no_workshop'}` while the owner has none.
