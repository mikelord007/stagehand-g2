# Stagehand — workshop chat alerts and agenda countdown on Even Realities G2

> When a teacher is presenting slides or live-coding in Google Meet or the Zoom Web App, Stagehand lets them catch
> "can't hear you" ×3, a shared deploy error, or a question everyone keeps asking — and see how much time is left in
> the current section — in one glance at their G2 glasses, acknowledge it with a tap, and keep teaching.

Track: **AI Assistants & Work**. Status and evidence: [TEST_RESULTS.md](TEST_RESULTS.md) · Open items:
[BLOCKERS.md](BLOCKERS.md) · Live run-through: [DEMO.md](DEMO.md) · Morning handoff: [HANDOFF.md](HANDOFF.md) ·
Design: [ARCHITECTURE.md](ARCHITECTURE.md) · API: [docs/API.md](docs/API.md)

![Simulator: audio alert](docs/screenshots/03-alert-audio.png)
![Simulator: home with section cue](docs/screenshots/07-home-section-2-cue.png)

*(Both images are framebuffer captures from the official `evenhub-simulator` 0.9.5, driven by
`scripts/simulator-e2e.mjs`. Chat was scripted test messages sent through the extension ingestion API; author names are prefixed `Test`.)*

## What it does

| Glasses (one thing at a time) | The app, on the phone or in a browser (setup and detail) |
| --- | --- |
| Home: `LIVE · 47 min left`, current section with remaining time or **OVER by 1:05**, one short teaching cue | Setup: sign in → workshop (from your calendar, or by hand) → browser extension (optional) → glasses check → start |
| Alert: `Audio issue · 3 people` / "3 participants report no sound." + two quotes; actions Acknowledge / Save question / Dismiss | Full alert evidence (every quoted message, author, time, recoveries), alert history |
| Questions: one saved question at a time; Mark answered / Defer / Next | Saved questions (open / deferred / answered, reopen, export unresolved) |
| Stale states rendered explicitly: `OFFLINE 0:42`, `Chat: STALE`, `Chat: open the chat panel` | Session controls, agenda editor, sensitivity settings, pairing & revocation, data deletion |

Alert categories: session problems (audio / video / screen share / unreadable screen), shared blockers (several people
stuck on the same step), repeated substantive questions, ordinary questions (phone only by default), chatter (ignored).
Counts are distinct people computed in code; Stagehand reports what chat says ("3 participants report no sound"),
never a diagnosis ("your mic is muted").

## Repository layout

```
apps/server      Fastify + node:sqlite backend (auth, ingestion, rules + Claude classification, timers, live WS)
apps/hub         Vite + React: the app (phone UI inside the Even app, same app in a browser), G2 renderer (Even Hub SDK)
apps/extension   Chromium MV3 extension: Google Meet + Zoom Web App chat capture
packages/shared  zod schemas, API/WS contract, pure timer, dedupe keys, glasses view-model
scripts/         artifact verification, official-simulator e2e, browser smoke check
```

## Prerequisites

- **Node.js ≥ 22.13** (uses the built-in `node:sqlite`; tested on 22.14). npm 10.
- Windows, macOS or Linux. Commands below work in PowerShell, Git Bash and POSIX shells unless marked.
- Chromium-based browser (Chrome / Edge) for the extension.
- For the glasses: the Even Realities app with G2 (and optionally R1 ring), or the official simulator
  (`@evenrealities/evenhub-simulator`, installed as a dev dependency).
- Optional: an Anthropic API key for AI classification (without it Stagehand runs in a clearly labelled rules-only
  fallback mode).

## Clean checkout → running in 5 commands

```bash
git clone https://github.com/mikelord007/stagehand-g2.git && cd stagehand-g2
npm ci
cp .env.example .env            # PowerShell: Copy-Item .env.example .env   (edit ANTHROPIC_API_KEY if you have one)
npm run build                   # shared → hub (the app) → server → extension
npm run start -w apps/server    # http://localhost:8787  (serves the app too)
```

In a second terminal:

```bash
npm run bootstrap               # prints a single-use setup code (valid 15 min)
```

Open http://localhost:8787 and sign in with the code (on a fresh server without Google sign-in the code is also in
the server's startup log), then follow the setup steps (workshop → browser extension → glasses check → start). See [Sign in](#sign-in) for Google sign-in and for adding your phone.

Development mode (hot reload): `npm run dev:server` (tsx watch, port 8787) and `npm run dev:hub` (Vite, port 5173;
enter `http://localhost:8787` as the server address).

### Everything at once (CI-style)

```bash
npm run check   # typecheck → lint → 303 tests → builds → extension ZIP + .ehpk → artifact verification
```

## Configuration (.env)

See [.env.example](.env.example). Key settings:

| Variable | Default | Notes |
| --- | --- | --- |
| `STAGEHAND_PORT` / `STAGEHAND_HOST` | `8787` / `0.0.0.0` | |
| `STAGEHAND_DB_FILE` | `./data/stagehand.sqlite` (relative to `apps/server`) | put on persistent storage |
| `STAGEHAND_CORS_ORIGINS` | `*` | safe because auth is bearer tokens, never cookies; or a comma-separated allowlist |
| `ANTHROPIC_API_KEY` | empty | server-side only. Empty → visible "Rules only" fallback |
| `STAGEHAND_AI_MODEL` | `claude-opus-5-5` | any Messages-API model id |
| `STAGEHAND_AI_EFFORT` / `_TIMEOUT_MS` / `_MAX_RETRIES` | `low` / `8000` / `1` | |
| `STAGEHAND_AI_SESSION_TOKEN_BUDGET` | `300000` | hard per-session cap; beyond it → rules only |
| `STAGEHAND_AI_ACCOUNT_DAILY_TOKEN_BUDGET` | `2000000` | per account per UTC day, across chat grouping, calendar, briefs and answer drafts; `0` = unlimited. Beyond it AI features say so and fall back until the next UTC day |
| `STAGEHAND_PLUGIN_SERVER_URL` | — | build-time default server for the packaged `.ehpk` + its network whitelist |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | empty | enables **Sign in with Google** and Google Calendar import (see below) |
| `STAGEHAND_PUBLIC_URL` | `http://localhost:<port>` | the URL phones and browsers use to reach the server; the Google redirect URI is `<this>/api/google/callback`. Must be public HTTPS to sign in from a phone |
| `STAGEHAND_ALLOWED_EMAILS` | empty | comma-separated Google emails that may sign in (case-insensitive). Empty = any Google account may sign up |
| `STAGEHAND_SECRET_KEY` | generated into `data/secret.key` | 32-byte key that encrypts Google tokens at rest |
| `STAGEHAND_CALENDAR_DAYS` / `_SCAN_MINUTES` | `30` / `60` | look-ahead window; automatic rescans while connected |
| `STAGEHAND_FETCH_WEB_LINKS` | `true` | read public web pages linked from events / added as materials |

## Sign in

There is no separate admin site and no password. Everything happens in the Stagehand app (the phone app inside the Even
Realities app, or the same app in a browser). Each signed-in app is a *device* of your account with full rights:
create/import/delete workshops, calendar, materials, settings, extension pairing codes, data deletion, devices.

- **Sign in with Google** (when the server has `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`): the app opens Google's
  consent screen in the system browser (Google does not allow it inside an embedded app view), you approve once, and
  the app is signed in *and* your Google Calendar is connected. Each Google account is its own, isolated Stagehand
  account. The first time you sign in with the Google account whose calendar an existing local account had already
  connected, you get that account with all its workshops and devices.
- **Setup code** (servers without Google, or as a fallback): `npm run bootstrap` prints a single-use code valid 15
  minutes; a fresh server also logs one at startup. `npm run bootstrap -- --email you@example.com` prints a code for
  the account that signs in with that Google email.
- **Add another device**: in a signed-in app, create a one-time sign-in code (10 minutes) and enter it on the other
  phone or browser. Signing in on a new device never signs the others out; signing out affects only that device.
  Devices can be removed from the device list at any time and stop working immediately.
- **Browser extension**: paired with its own one-time code from the app. It can only send chat and post approved
  answers; it cannot read anything.

`STAGEHAND_ALLOWED_EMAILS` restricts which Google accounts may sign in. Leave it empty only if anyone who can reach
the server may create an account on it (accounts cannot see each other's data, but each can use the server's AI key
up to `STAGEHAND_AI_ACCOUNT_DAILY_TOKEN_BUDGET` tokens per day).

## Hosting behind a public URL (Tailscale Funnel)

For the phone to sign in with Google — and to reach the server from anywhere — the server needs a public HTTPS URL.
Google accepts only `http://localhost` or a public HTTPS host as OAuth redirect URI; a LAN address such as
`http://192.168.1.4:8787` cannot work (the app shows this, from `redirectReachable` in `GET /api/google/status`).

With Tailscale on the computer that runs the server:

```bash
tailscale funnel --bg 8787        # prints https://<machine>.<tailnet>.ts.net
```

Then in `.env`:

```bash
STAGEHAND_PUBLIC_URL=https://<machine>.<tailnet>.ts.net
STAGEHAND_ALLOWED_EMAILS=you@example.com          # recommended: the URL is reachable from the whole internet
STAGEHAND_PLUGIN_SERVER_URL=https://<machine>.<tailnet>.ts.net   # so the packaged app needs no server address
```

and in Google Cloud → your OAuth client → **Authorized redirect URIs** add exactly
`${STAGEHAND_PUBLIC_URL}/api/google/callback`, e.g. `https://<machine>.<tailnet>.ts.net/api/google/callback`.
Restart the server. Any HTTPS reverse proxy with WebSocket support (`/ws`) works the same way; the server itself
never assumes `localhost`. Rate limits use the client address from `X-Forwarded-For`, so run the server only behind
a proxy you control (Funnel and the bundled Caddy set that header).

## AI provider and fallback

- With `ANTHROPIC_API_KEY` set, ambiguous messages (possible blockers, questions, unclear free text) are batched
  (1.2 s debounce, ≤20 messages) and classified/grouped by Claude via structured output (`messages.parse` + zod),
  then re-validated: unknown ids are dropped, counts are computed in code, labels are length-limited and stripped of
  links. Obvious session problems never wait for the AI (deterministic rules, sub-second).
- Without a key, or when the AI times out / returns invalid output / refuses / exceeds the budget, grouping uses a
  deterministic token-overlap fallback. Every surface says so: status bar "AI: Rules only", alerts "Grouped by Rules
  (AI fallback)", glasses footer "AI fallback". After a failure the AI is retried after 60 s.
- Chat text is untrusted data. Prompt-injection text is classified like any other message; the model has no tools and
  cannot change timers, post messages, mark questions answered or access secrets.
- **Disclosure:** captured chat is sent to your Stagehand server and, when AI is enabled, to Anthropic for
  classification. Turn AI off per workshop in Settings. Delete a session's chat or a whole workshop in Data.

## Google Calendar, workshop materials and suggested answers

1. In Google Cloud: create a project, enable the **Google Calendar API** and the **Google Drive API**, configure the
   OAuth consent screen (type External, add yourself as a test user) and create an **OAuth client ID** of type *Web
   application* with the authorized redirect URI shown in the app (Calendar tab), i.e.
   `<STAGEHAND_PUBLIC_URL>/api/google/callback`.
2. Put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env` (and `STAGEHAND_PUBLIC_URL`, see
   [Hosting behind a public URL](#hosting-behind-a-public-url-tailscale-funnel)) and restart. Signing in with Google
   connects the calendar in the same step; an account that signed in with a setup code connects it under
   **Calendar** → **Connect Google Calendar**.
3. **Scan calendar.** Claude reads the next 30 days of timed events and marks the workshops you teach. For each
   suggestion it reads the event description, attached or linked Google Slides/Docs/Sheets/PDFs (read-only Drive
   access) and linked public web pages, and proposes an agenda. **Create workshop** turns a suggestion into a
   Stagehand workshop (edit the agenda first if you like); nothing is created automatically.
4. The workshop's **Materials** tab lists every source and Claude's technical brief. Add more links or notes there.
5. During the workshop, when several people ask the same thing or hit the same blocker, Claude drafts a short reply
   grounded only in those materials (a draft whose link is not in the materials is discarded). The glasses show
   *Answer: …* with **Post answer to chat**; the app lets you edit it first. Only an approved answer is
   queued; the browser extension types it into the meeting chat and confirms (alert shows "Answer posted in chat").

Scopes: `calendar.events.readonly` and `drive.readonly`, plus `openid email`. Tokens stay on the server, encrypted.
Calendar events, materials and the relevant chat messages are sent to Anthropic when AI is enabled.
Google treats `drive.readonly` as a restricted scope: personal use with your own account as a test user works
without Google's app verification; publishing to other users would need it.

## Browser extension (Google Meet + Zoom Web App)

1. `npm run build -w apps/extension` (or use `artifacts/stagehand-extension-0.1.0.zip`, unzipped).
2. Chrome/Edge → `chrome://extensions` (or `edge://extensions`) → enable **Developer mode** → **Load unpacked** →
   select `apps/extension/build`.
3. In the app: **Settings** → **Devices** → *Pair the browser extension* → **Get an extension code**. In the extension popup enter the server address and the code → **Pair**
   (the browser asks for permission to reach that server only).
4. Join the meeting **in a browser tab** (Meet: `meet.google.com/...`; Zoom: the **Web App** at
   `app.zoom.us/wc/...` — "Join from your browser"). Native Zoom desktop-app chat cannot be captured.
5. **Open the chat panel and keep it open.** Capture reads the chat DOM; closing the panel pauses capture (shown as
   "Chat: open the chat panel").
6. Popup → choose the meeting tab → **Start capture**. Stop anytime; capture also stops when the tab closes or the
   meeting ends.

Only messages visible to the host in that tab are captured, starting from when you press Start (history already on
screen is skipped unless you tick "include messages already visible"). Private/direct messages and messages whose
audience is unclear are never forwarded. The teacher's own messages are excluded. Details, selector assumptions and
how to re-verify them: [apps/extension/README.md](apps/extension/README.md). **Meet/Zoom selectors have not been
verified against a live meeting yet** — see [BLOCKERS.md](BLOCKERS.md).

## Glasses: official simulator

```bash
npm run dev:server                       # terminal 1 (port 8787)
npm run dev:hub                          # terminal 2 (port 5173)
# In the app: Settings → Devices → "Add another device" → Get a sign-in code, then:
node node_modules/@evenrealities/evenhub-simulator/bin/index.js "http://localhost:5173/?server=http://localhost:8787&pair=<SIGN-IN-CODE>" --automation-port 9898
```

Simulator input: click / scroll in the simulator window, or `curl -X POST http://127.0.0.1:9898/api/input -H "content-type: application/json" -d "{\"action\":\"click\"}"`
(`up`, `down`, `click`, `double_click`). Screenshot: `GET http://127.0.0.1:9898/api/screenshot/glasses`.
The fully scripted run used for TEST_RESULTS: `node scripts/simulator-e2e.mjs`.

Gestures on glasses: **scroll** moves the selection in the action list, **tap** runs it, **double-tap** goes back
(on the home page it opens the system exit dialog). Everything is also available on the phone.

## Glasses: real G2 via the Even app

The phone cannot reach your computer at `localhost`. Use one of:

- **Same Wi-Fi (LAN):** run the server on your PC and use `http://<PC-LAN-IP>:8787` (Windows: `ipconfig`; allow
  Node through Windows Defender Firewall for private networks).
- **HTTPS tunnel:** e.g. `cloudflared tunnel --url http://localhost:8787` or `ngrok http 8787` → use the `https://` URL.
- **Deployed server:** see Deployment below.

**Development sideload (hot reload, QR):**

```bash
npm run dev:hub
npx evenhub qr --url "http://<PC-LAN-IP>:5173/?server=http://<PC-LAN-IP>:8787"
```

Scan the QR in the Even app (developer/sideload screen), then sign in on the phone: with Google, or with a code from
**Settings → Devices → Add another device** on a device that is already signed in (or append `&pair=<CODE>` to the
QR URL).

**Packaged app (.ehpk):**

```bash
STAGEHAND_PLUGIN_SERVER_URL=https://stagehand.example.com npm run package -w apps/hub
# PowerShell: $env:STAGEHAND_PLUGIN_SERVER_URL="https://stagehand.example.com"; npm run package -w apps/hub
# → artifacts/stagehand-0.1.0.ehpk  (official `evenhub pack`, network whitelist = that origin)
```

The prebuilt `artifacts/stagehand-0.1.0.ehpk` defaults to `http://192.168.1.4:8787` (this machine's LAN address
when it was built); the sign-in screen has a small **Change server** link for development. Private testing of a
`.ehpk` goes through the Even Hub developer portal (`evenhub upload`/`create` + beta testers) — that is a publishing
step and was intentionally **not** performed.

## Deployment (single instance, SQLite, HTTPS)

Stagehand is designed for one server instance with SQLite on persistent storage (in-memory rate limits and AI queue).

```bash
cp .env.example .env                   # set ANTHROPIC_API_KEY, STAGEHAND_CORS_ORIGINS if you restrict origins
STAGEHAND_DOMAIN=stagehand.example.com docker compose up -d --build
docker compose exec stagehand node --disable-warning=ExperimentalWarning dist/bootstrap.js   # setup code (not needed with Google sign-in)
```

`docker-compose.yml` runs the app with a named volume at `/data` and Caddy in front for automatic HTTPS
(`deploy/Caddyfile`). Without Docker: `npm ci && npm run build && npm run start -w apps/server` behind any HTTPS
reverse proxy that supports WebSockets (`/ws`). Back up the SQLite file (and its `-wal`) to keep state.

**Reconnect behaviour:** all authoritative state (timer timestamps, alerts, questions) lives in SQLite. Clients
receive a full snapshot on every (re)connect, so a phone that slept, a WebView that Android suspended, or a server
restart all recover by reconnecting — the app retries with backoff and refetches on foreground. The extension
buffers up to 500 messages while the server is unreachable and retries with backoff.

## Testing

```bash
npm test                          # all unit/integration tests (vitest)
npx vitest run --project server   # or shared | extension | hub
node scripts/simulator-e2e.mjs    # official simulator, scripted (opens the simulator window)
node scripts/browser-smoke.mjs    # Edge/Chrome: extension service worker + popup, app screenshots
```

## Security notes

No default passwords: you sign in with Google (consent in the system browser, authorization code + PKCE) or with a
single-use setup code from the server CLI. Accounts are isolated from each other. Sign-in requests, setup codes and
pairing codes are single-use, expire after 10–15 minutes, are rate-limited and redeem into revocable, expiring bearer
tokens (hashed at rest; Google tokens encrypted at rest). API keys live only in the server environment. Logs exclude
request bodies (chat), auth headers, tokens and OAuth codes/states; the only secret ever logged is the first-run
setup code.

Known limitation of Google sign-in: like every "approve in the browser, collect in the app" flow, someone who gets
you to open *their* sign-in link and approve it with *your* Google account would be signed in to your Stagehand
account. Only approve a sign-in you started yourself, and remove devices you do not recognise from the device list.
