# Stagehand server API (v1)

All request/response bodies are JSON and are validated with the zod schemas in
`packages/shared/src/api.ts` / `schemas.ts`. Errors: `{ "error": "<code>", "message": "..." }`
with an appropriate HTTP status (400 invalid, 401 unauthenticated, 403 forbidden, 404, 409 conflict,
413 too large, 429 rate limited, 503 unavailable).

Authentication is `Authorization: Bearer <token>`. Tokens are random 256-bit values, stored hashed.

| Token kind | How obtained | Can do |
| --- | --- | --- |
| owner | `POST /api/auth/owner-login` with a single-use login code printed by `npm run bootstrap` (server CLI) | everything for the owner's workshops |
| plugin | `POST /api/pair` with a pairing code of kind `plugin` | read one workshop + its sessions, perform `SessionAction`s, edit agenda/settings of that workshop |
| extension | `POST /api/pair` with a pairing code of kind `extension` | ingest + heartbeat for one workshop only |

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
- `POST /api/workshops/:wid/pairing-codes` `{ kind }` (owner) → `{ code, kind, expiresAt }` (10 min, single use)
- `GET /api/workshops/:wid/clients` (owner) → `PairedClient[]`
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
- `POST /api/sessions/:sid/replay` `ReplayRequest` (owner or plugin) → `{ ok: true, scenario, messageCount }` —
  runs a **labelled** replay scenario through the real ingestion → classification → alert → live-stream path.
  Messages are stored with `isReplay=true`, `platform='replay'`.

## Ingestion (extension token)

- `POST /api/ingest/batch` `IngestBatchRequest` → `IngestBatchResponse`
  - body limit 256 KiB, ≤100 messages; dedupes on `(sessionId, sourceKey)`
  - only `scope: 'everyone'` messages are stored; others are rejected with a reason
  - 409 `no_active_session` if the workshop has no non-ended session (extension keeps buffering)
- `POST /api/ingest/heartbeat` `HeartbeatRequest` → `{ ok: true, sessionId|null }`

## Live stream

`GET /ws` (WebSocket). First client frame must be within 5 s:

```json
{ "type": "hello", "token": "<owner or plugin token>", "workshopId": "<wid>", "clientTime": 1700000000000 }
```

Server replies `{ "type": "ready", serverTime, clientTime, kind }` then `{ "type": "snapshot", snapshot }`, and a new
full snapshot after every change (coalesced, ≤ 5/s) plus every 15 s. Snapshots are authoritative; clients replace
their state wholesale, so missed frames never matter. Clients may send `{type:'ping', clientTime}` (→ `pong`, used for
clock offset) and plugins send `{type:'client_status', glasses: GlassesStatus}` to report what the glasses actually
rendered. Unauthorized/invalid hello → `{type:'error'}` and close code 4401/4403.
