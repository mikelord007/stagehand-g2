# Stagehand architecture

Stagehand lets a teacher running an online workshop (Google Meet or the Zoom **Web App**) keep their eyes on
their slides or code while Even Realities G2 glasses show (a) the countdown and current agenda section and (b) at
most one short, evidence-backed alert when the chat says something needs their attention.

```
 Meet / Zoom Web App tab                 Stagehand server (single instance)                 Phone (Even app WebView)        G2
 ┌──────────────────────┐  HTTPS POST   ┌─────────────────────────────────────────┐  WSS   ┌──────────────────────────┐ BLE ┌─────┐
 │ content script       │──────────────►│ /api/ingest/batch (extension token)     │───────►│ the app (React)          │────►│text │
 │  Meet / Zoom adapter │  via service  │  validate → scope filter → dedupe        │snapshot│  phone UI (setup/review) │     │list │
 │  MutationObserver +  │  worker queue │  (session, sourceKey) UNIQUE             │        │  glasses renderer:       │◄────│taps │
 │  bounded rescans     │               │  rules (instant) ─┬─► clusters ─► alerts │        │   buildGlassesPage →     │     └─────┘
 └──────────────────────┘               │                   └─► AI batch (Claude,  │        │   createStartUp/rebuild/ │
   popup: pair, choose tab,             │                       structured output) │◄───────│   textContainerUpgrade   │
   Start/Stop, health                   │  timers (derived from timestamps)        │ HTTP   └──────────────────────────┘
                                        │  saved questions, events, metrics        │ actions   in a browser: the same app,
                                        │  SQLite (WAL) + migrations               │           served by the server at "/"
                                        └─────────────────────────────────────────┘
```

## Components

| Path | What |
| --- | --- |
| `packages/shared` | zod schemas for every entity and the HTTP/WS contract; pure timer maths; dedupe keys; clock sync; the glasses view-model (`buildGlassesPage`) shared by the SDK renderer and the labelled browser preview. |
| `apps/server` | Fastify 5 + `node:sqlite`. Auth/pairing, ingestion, intelligence engine, timers, WebSocket hub, metrics, Google Calendar import (`calendar.ts`, `integrations/google.ts`), workshop materials (`context.ts`, `integrations/materials.ts`, `integrations/web.ts`), answer drafts and the chat outbox (`answers.ts`). Serves the built dashboard. |
| `apps/extension` | Chromium MV3 extension with separate Meet and Zoom Web App adapters and a terminable service worker with a persisted queue. |
| `apps/hub` | Vite + React app: the phone UI inside the Even app's WebView (and the same app in any browser), and the G2 renderer through `@evenrealities/even_hub_sdk`. |

## Important decisions

**Authoritative state lives on the server.** The phone WebView may be suspended (Android) and WebSockets drop in the
background, so the app holds no state that matters. Every change produces a new full *snapshot* (small: session,
timer, ≤60 alerts, saved questions, statuses) pushed over the WebSocket (coalesced to ≤5/s, plus a 15 s heartbeat).
A reconnecting client simply receives the latest snapshot; there is no event replay to get wrong. Actions are HTTP
POSTs carrying a `clientActionId`, recorded in `processed_actions`, so retries are idempotent.

**Timer = function of timestamps.** `TimerState` stores `startedAt`, pause intervals, the section visit log (active
elapsed time at entry), explicit per-section extensions and an explicit workshop extension. `computeTimer(state, now)`
derives everything; clients use `serverNow` + an NTP-style offset (`ClockSync`) so a skewed phone clock still shows
the right numbers. Section extensions never move the workshop deadline. Milestones are keyed
(`section:<id>:<visit>:warn`, `workshop:5min`, …) and persisted once fired, so warnings never repeat.

**Two-tier intelligence.**
1. *Deterministic rules* (`intelligence/rules.ts`) handle obvious, urgent signals instantly: audio / video / screen /
   readability complaints, recoveries and negations ("audio is fine", "I can hear now", "not stuck anymore"),
   agreements ("same", "+1", attached to the most recent active cluster), mic checks and chatter. A message can carry
   several signals ("I can hear you now but the screen is black").
2. *AI* (`intelligence/ai.ts`) classifies ambiguous messages and semantically groups blockers and questions. It is
   batched (debounce 1.2 s, ≤20 messages), bounded (≤10 existing clusters with 2 examples each, text truncated),
   time-limited (SDK timeout + overall abort), retry-bounded, and budgeted per session (token counter in SQLite).
   It uses `client.messages.parse` with a zod output format and **re-validates** the result: unknown message ids,
   unknown cluster ids, duplicate ids and kind mismatches are discarded; labels are length-limited and URL-stripped.
   On any failure (no key, timeout, invalid output, refusal, budget) the batch is grouped by a token-overlap fallback
   and the status shows `fallback` with a reason. A 60 s circuit breaker avoids making every message wait on a
   failing provider, then the AI is probed again.

**Counting is done in code.** Clusters store members (message id, author key, identity quality, time, recovery flag).
An alert fires when the number of *distinct identifiable authors* within the rolling window reaches the configurable
threshold (defaults: session problems 2 / 45 s, shared blockers 3 / 45 s, repeated questions 2 / 300 s). One person
repeating themselves is one author. Identity is usually only the display name (`identityQuality: display_name`); the
alert says "Counted by display name — names are not verified identities." Messages without an author are never counted.

**One alert at a time.** Alerts are per cluster and *updated in place* (same id, `revision` bumps) as evidence grows.
The server computes `focusAlertId` = highest severity (session problem 3 > blocker 2 > repeated question 1), oldest
first. Ordinary single questions are severity 0 and stay on the phone/desktop unless the teacher opts in.
Acknowledge/dismiss puts the cluster into cooldown (120 s / 300 s); only evidence posted after the acknowledgement,
from enough distinct people, after the cooldown, raises a *recurrence* (new alert id, `recurrence + 1`).

**Untrusted chat.** Student text is data everywhere: rules only describe it, the AI prompt states it is data and
encloses it as JSON, the AI has no tools and its output can only (re)label messages it was given. The AI cannot
change timers, post messages, mark questions answered or see secrets; the API key exists only in the server
environment. Saved questions change status only by explicit teacher action.

**Auth: accounts and devices.** There is no dashboard role and no password. An *account* (a row in `owners`) is one
teacher: one Google identity (`owners.google_sub`, Google's stable subject id) or, on servers without Google, the
local account. Every row of every other table hangs off an account, and every authorization check compares the
token's account with the row's account, so accounts are isolated from each other; ids of foreign data answer like
ids that do not exist.

Every signed-in app instance (phone WebView or browser) is an *app device* with full rights on its account (token
kind `plugin`, a `paired_clients` row; legacy `owner` tokens have the same rights without a device row). The browser
extension is an `extension` device: ingest, heartbeat and the answer outbox only. Three ways to get an app device:

1. *Sign in with Google* (`accounts.ts`, `integrations/google.ts`). The app may be an embedded WebView, where Google
   refuses OAuth, so: `POST /api/auth/google/start` creates a login request (10 min, poll secret stored hashed) and
   an OAuth state bound to it (PKCE); the app opens the consent URL in the system browser; `/api/google/callback`
   exchanges the code, reads `sub`/`email`, finds or creates the account, stores the Google tokens for it (so
   Calendar is connected by the same consent) and marks the request approved; the app's `POST /api/auth/google/poll`
   then mints the device token — once, in that response only. OAuth states are single use and carry their flow
   (`connect` for an account that is already signed in, `login` for a login request); the callback takes both the
   flow and the target from the state row, never from the caller. A first sign-in whose verified email equals the
   email of the Google Calendar already connected to exactly one account without a Google identity *claims* that
   account, which is how pre-existing local data follows its owner. `STAGEHAND_ALLOWED_EMAILS` restricts who may sign in.
2. *Setup code*: `npm run bootstrap` (or the startup log, when nobody is signed in and Google is not configured)
   prints a single-use, 15-minute code; `POST /api/auth/setup-code` turns it into an app device.
3. *Add another device*: any app device mints a 10-minute single-use code (`pairing_codes`, kind `plugin`) that
   another phone/browser redeems at `POST /api/pair` into an app device of the same account. Extension pairing uses
   the same machinery with kind `extension`.

Code and login-request redemption is rate-limited per IP. Bearer tokens are 256-bit random values stored as SHA-256
hashes; they expire (30 days default) and can be revoked per device. Signing in elsewhere never revokes other
devices; signing out revokes only that device. Revocation is checked on every HTTP request and on every WebSocket
push, and open sockets of revoked devices are closed (4401). Because nothing uses cookies, CORS can safely be `*`
(configurable). Devices follow the account's *active workshop* (`activeWorkshopId` in `auth.ts`); a socket follows it
when `hello.workshopId` is empty and stays on one workshop when it names one.

**AI budgets.** Two counters in SQLite: tokens per session (`sessions.ai_tokens_used`) and tokens per account per UTC
day (`ai_usage`, `STAGEHAND_AI_ACCOUNT_DAILY_TOKEN_BUDGET`, across chat classification, calendar detection/agenda,
briefs and answer drafts). When either is spent the feature degrades the same labelled way as "no AI": rules-only
grouping, `no_answer` with the reason, calendar events listed without detection. One account spending its budget
never affects another.

**Capture.** Content scripts are injected only on explicit Start into the selected tab. They never see the token;
batches go to the service worker, which validates sender tab/capture id and payload, persists a bounded queue in
`chrome.storage`, and uses alarms for retry/heartbeat (no immortal loops). Dedupe keys come from native ids when
available, otherwise from author + timestamp label + text + occurrence index (so genuine repeats survive and
re-observation does not duplicate); the server enforces `UNIQUE(session_id, source_key)`. Only `scope: everyone`
messages are accepted — private/DM and ambiguous-scope messages are dropped in the extension and rejected again on
the server. See `apps/extension/README.md` for selector assumptions.

**Glasses UI.** 576×288 monochrome, SDK text and list containers only: header (status + total remaining), body
(section, section remaining/overtime, cue — or alert body + 2 evidence quotes), footer (capture / AI state), and a
native list for actions (scroll to select, tap to run). Timer ticks update text in place (`textContainerUpgrade`);
only page/menu changes rebuild. Root double-tap calls `shutDownPageContainer(1)` (system exit dialog). Offline and
stale-capture states are rendered explicitly so a quiet workshop is distinguishable from a broken pipeline.

**Storage & retention.** SQLite (WAL) with ordered SQL migrations. Single instance assumption (in-memory rate
limiting and AI queue). Messages are bounded to 5,000 per session; the teacher can delete a session's chat (alerts and
saved questions keep their status but lose quoted text) or the whole workshop. Logs never include bodies or tokens.

**Calendar → workshop → answers.** Google OAuth (code + PKCE, offline) gives the server read-only Calendar events and
Drive access; tokens are AES-256-GCM encrypted in SQLite. A scan sends event summaries to Claude
(`detect_workshops`), and for suggested workshops fetches materials (Drive export to text / PDF bytes; other links via
a fetcher that pins each connection to a resolved *public* IP, so links can't reach the server's network) and asks
for an agenda (`propose_agenda`). Importing is always an explicit action in the app. The materials and Claude's brief
(`write_brief`) form the workshop context. When an answerable alert (repeated question / shared blocker) is raised,
`draft_answer` gets the brief + sources (prompt-cached) + the chat evidence and returns a structured draft or "can't
answer from the materials". Validation drops drafts whose URLs are not literally in the materials. Every calendar,
material and chat text is wrapped as untrusted data; the model has no tools.

**Posting needs approval.** `approve_answer` (from the app or the glasses) writes an `outbox` row and acknowledges
the alert. The extension long-polls `/api/ingest/outbox` (leases 60 s, max 3 attempts, only for the current run), types
the text into the chat of the tab it is capturing, verifies it appeared and reports the result, which drives the
alert's answer status (`posting` → `posted` / `post_failed`).

## Latency

Session problems take the synchronous rules path: ingest → cluster → alert → WebSocket push (≤200 ms coalescing). The
server records `capture_to_alert` per alert (extension observation time mapped to server clock → alert raise) and
`alert_to_render_*` when the app on the phone reports what it rendered. See `TEST_RESULTS.md` for measured numbers.
