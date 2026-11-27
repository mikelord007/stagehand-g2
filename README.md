# Stagehand — workshop chat alerts and agenda countdown on Even Realities G2

> When a teacher is presenting slides or live-coding in Google Meet or the Zoom Web App, Stagehand lets them catch
> "can't hear you" ×3, a shared deploy error, or a question everyone keeps asking — and see how much time is left in
> the current section — in one glance at their G2 glasses, acknowledge it with a tap, and keep teaching.

Track: **AI Assistants & Work**. Status and evidence: [TEST_RESULTS.md](TEST_RESULTS.md) · Open items:
[BLOCKERS.md](BLOCKERS.md) · Demo script: [DEMO.md](DEMO.md) · Morning handoff: [HANDOFF.md](HANDOFF.md) ·
Design: [ARCHITECTURE.md](ARCHITECTURE.md) · API: [docs/API.md](docs/API.md)

![Simulator: audio alert](docs/screenshots/03-alert-audio.png)
![Simulator: home with section cue](docs/screenshots/07-home-section-2-cue.png)

*(Both images are framebuffer captures from the official `evenhub-simulator` 0.9.5, driven by
`scripts/simulator-e2e.mjs`. Chat author names are prefixed `[replay]` because the chat was scripted.)*

## What it does

| Glasses (one thing at a time) | Phone / desktop (setup and detail) |
| --- | --- |
| Home: `LIVE · 47 min left`, current section with remaining time or **OVER by 1:05**, one short teaching cue | Onboarding: workshop → agenda → pair extension → connect plugin → connection test → start |
| Alert: `Audio issue · 3 people` / "3 participants report no sound." + two quotes; actions Acknowledge / Save question / Dismiss | Full alert evidence (every quoted message, author, time, REPLAY badge, recoveries), alert history |
| Questions: one saved question at a time; Mark answered / Defer / Next | Saved questions (open / deferred / answered, reopen, export unresolved) |
| Stale states rendered explicitly: `OFFLINE 0:42`, `Chat: STALE`, `Chat: open the chat panel` | Session controls, agenda editor, sensitivity settings, pairing & revocation, data deletion, labelled demo/replay |

Alert categories: session problems (audio / video / screen share / unreadable screen), shared blockers (several people
stuck on the same step), repeated substantive questions, ordinary questions (phone only by default), chatter (ignored).
Counts are distinct people computed in code; Stagehand reports what chat says ("3 participants report no sound"),
never a diagnosis ("your mic is muted").

## Repository layout

```
apps/server      Fastify + node:sqlite backend (auth, ingestion, rules + Claude classification, timers, live WS)
apps/hub         Vite + React: desktop dashboard, phone UI in the Even Hub plugin, G2 renderer (Even Hub SDK)
apps/extension   Chromium MV3 extension: Google Meet + Zoom Web App chat capture
packages/shared  zod schemas, API/WS contract, pure timer, dedupe keys, glasses view-model
packages/fixtures labelled replay scenarios + synthetic DOM fixtures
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
npm run build                   # shared → hub (dashboard) → server → extension
npm run start -w apps/server    # http://localhost:8787  (serves the dashboard too)
```

In a second terminal:

```bash
npm run bootstrap               # prints a single-use owner login code (valid 15 min)
```

Open http://localhost:8787 → **Check connection** → choose the owner role, enter the **Owner login code** → **Sign in**, then follow the onboarding wizard (create workshop → pair extension → connect plugin → connection test → start).

Development mode (hot reload): `npm run dev:server` (tsx watch, port 8787) and `npm run dev:hub` (Vite, port 5173;
enter `http://localhost:8787` as the server address).

### Everything at once (CI-style)

```bash
npm run check   # typecheck → lint → 223 tests → builds → extension ZIP + .ehpk → artifact verification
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
| `STAGEHAND_PLUGIN_SERVER_URL` | — | build-time default server for the packaged `.ehpk` + its network whitelist |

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

## Browser extension (Google Meet + Zoom Web App)

1. `npm run build -w apps/extension` (or use `artifacts/stagehand-extension-0.1.0.zip`, unzipped).
2. Chrome/Edge → `chrome://extensions` (or `edge://extensions`) → enable **Developer mode** → **Load unpacked** →
   select `apps/extension/build`.
3. Dashboard → **Pairing** → *Chat-capture extension* → **Generate pairing code**. In the extension popup enter the server URL and the code → **Pair**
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
# Dashboard → Pairing → "Even Hub phone plugin" → Generate pairing code, then:
node node_modules/@evenrealities/evenhub-simulator/bin/index.js "http://localhost:5173/?server=http://localhost:8787&pair=<PLUGIN-CODE>" --automation-port 9898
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

Scan the QR in the Even app (developer/sideload screen), then pair the phone with a **plugin** code from the
dashboard (or append `&pair=<CODE>` to the QR URL).

**Packaged plugin (.ehpk):**

```bash
STAGEHAND_PLUGIN_SERVER_URL=https://stagehand.example.com npm run package -w apps/hub
# PowerShell: $env:STAGEHAND_PLUGIN_SERVER_URL="https://stagehand.example.com"; npm run package -w apps/hub
# → artifacts/stagehand-0.1.0.ehpk  (official `evenhub pack`, network whitelist = that origin)
```

The prebuilt `artifacts/stagehand-0.1.0.ehpk` defaults to `http://192.168.1.4:8787` (this machine's LAN address
when it was built); the server address can also be changed in the plugin's setup screen. Private testing of a
`.ehpk` goes through the Even Hub developer portal (`evenhub upload`/`create` + beta testers) — that is a publishing
step and was intentionally **not** performed.

## Deployment (single instance, SQLite, HTTPS)

Stagehand is designed for one server instance with SQLite on persistent storage (in-memory rate limits and AI queue).

```bash
cp .env.example .env                   # set ANTHROPIC_API_KEY, STAGEHAND_CORS_ORIGINS if you restrict origins
STAGEHAND_DOMAIN=stagehand.example.com docker compose up -d --build
docker compose exec stagehand node --disable-warning=ExperimentalWarning dist/bootstrap.js   # owner login code
```

`docker-compose.yml` runs the app with a named volume at `/data` and Caddy in front for automatic HTTPS
(`deploy/Caddyfile`). Without Docker: `npm ci && npm run build && npm run start -w apps/server` behind any HTTPS
reverse proxy that supports WebSockets (`/ws`). Back up the SQLite file (and its `-wal`) to keep state.

**Reconnect behaviour:** all authoritative state (timer timestamps, alerts, questions) lives in SQLite. Clients
receive a full snapshot on every (re)connect, so a phone that slept, a WebView that Android suspended, or a server
restart all recover by reconnecting — the plugin retries with backoff and refetches on foreground. The extension
buffers up to 500 messages while the server is unreachable and retries with backoff.

## Testing

```bash
npm test                          # all 223 unit/integration tests (vitest)
npx vitest run --project server   # or shared | extension | hub
node scripts/simulator-e2e.mjs    # official simulator, scripted (opens the simulator window)
node scripts/browser-smoke.mjs    # Edge/Chrome: extension service worker + popup, dashboard screenshots
```

Replay/demo mode (always labelled REPLAY): dashboard → **Demo** tab, or
`npm run replay -w apps/server -- --server http://localhost:8787 --token <extension token> --scenario audio_complaints`.

## Security notes

No default passwords: the owner logs in with a single-use code from the server CLI. Pairing codes are single-use,
expire after 10 minutes, are rate-limited and redeem into scoped, revocable, expiring bearer tokens (hashed at rest).
API keys live only in the server environment. Logs exclude request bodies (chat) and auth headers.
