# Test results

Run on 2026-11-27 (overnight build); updated 2026-11-29 after removing demo mode and adding Google Calendar, materials and answers, on Windows 11 Home (10.0.26300), Node v22.14.0, npm 10.9.2.

## Verification matrix

| Area | Status | Evidence |
| --- | --- | --- |
| Shared domain logic (timer, dedupe, clock, glasses view-model) | ✅ Verified by automated tests | 19 tests |
| Server: auth, pairing, ingestion, intelligence, timers, WS, persistence | ✅ Verified by automated tests | 99 tests incl. restart with a real SQLite file and real WebSocket clients |
| Accounts, Sign in with Google (start → browser consent → poll), app devices, setup-code devices, per-account AI budget | 🟨 Verified against a **fake Google API** only | `accounts.test.ts` (31 tests): happy path incl. calendar connected by the same consent; poll before consent; wrong / unknown poll secret (identical 401); expired and reused requests and states; declined consent; flow-bound states; allowlist; claiming the existing local account by calendar email (workshops and devices preserved, nobody signed out); a second Google account is empty and gets 404 / 4403 on every route for the first account's data; plugin-kind tokens with full rights; add-another-device code; setup code → device token; first-run setup code; tokens issued before migration 005 still work; daily budget per account and its reset; `redirectReachable`. **Not verified:** the real Google consent screen for sign-in, the system-browser round trip from the Even app WebView, a real Tailscale Funnel URL — see BLOCKERS.md 3d |
| Google OAuth + Calendar scan/import + Drive materials | 🟨 Verified against a **fake Google API** only | `calendar.test.ts`: PKCE/state, encrypted tokens, refresh, event filtering, Claude detection/agenda (scripted model), import, ignore, rescan. No real Google OAuth client was available — see BLOCKERS.md |
| Web-link fetching guard (SSRF) | ✅ Verified by automated tests | private/loopback/metadata addresses, ports, credentials and schemes refused (`materials.test.ts`) |
| Answer drafts → approval → outbox | ✅ Server verified by tests (scripted model) | drafting from materials, unknown-link drafts discarded, nothing queued before approval, edit, lease/retry/fail, ended run never posts |
| Posting answers into Meet/Zoom chat | 🟨 Synthetic DOM fixtures only | extension tests; chat-input/send selectors are UNVERIFIED — see BLOCKERS.md |
| Extension adapters (Meet + Zoom Web App) | 🟨 Verified against **synthetic** DOM fixtures only | 118 tests; fixtures are hand-written models (`apps/extension/test/fixtures/dom/`) — **not live-platform verification** |
| Extension loads in a real Chromium browser | ✅ Verified (Edge 158, headless) | `scripts/browser-smoke.mjs`: MV3 service worker started, popup rendered → `docs/screenshots/extension-popup-unpaired.png` |
| Live Google Meet capture | ❌ Not verified | No controlled Meet meeting/account was available. See BLOCKERS.md |
| Live Zoom Web App capture | ❌ Not verified | No controlled Zoom meeting/account was available. See BLOCKERS.md |
| Dashboard + phone UI | ✅ Verified by automated tests + real browser render | 67 hub tests (jsdom) + Edge screenshots of desktop (1366×900, incl. Calendar and Materials tabs) and phone (390×844) |
| Even Hub SDK integration on the **official simulator** | ✅ Verified | `evenhub-simulator` 0.9.5 driven via its automation API by `scripts/simulator-e2e.mjs` (details below) |
| Real AI (Anthropic): chat grouping, materials brief, answer drafts | ✅ Verified live 2026-11-29 (`claude-opus-5-5`) | Note added as material → brief written; three differently worded 403 messages (test chat via the ingestion API) → AI-grouped "Deploy fails with 403" blocker → ready draft "A 403 Forbidden on deploy means the Vercel CLI isn't logged in…" (2,083 tokens for the session) |
| Real Google OAuth + Calendar scan + Drive/web materials + Claude detection/agenda | ✅ Verified live 2026-11-29 | Owner connected their Google account (test-user app). Scan (9.7 s) of a real event "Workshop: Deploy your first API (Node.js + Vercel)" with a Meet link, an attached/linked Google Doc and two public links → suggested ("Live hands-on workshop you organize and teach…"), 4 sources read (event text, Google Doc via Drive export, nodejs.org, vercel.com/docs/cli), agenda of 4 sections with cues matching the handout |
| AI-unavailable fallback | ✅ Verified | tests + every simulator/browser run (status "Rules only", glasses footer "AI fallback") |
| Physical G2 glasses / Even app on phone | ❌ Not verified | No hardware available. See BLOCKERS.md |
| `.ehpk` packaging with the official CLI | ✅ Verified | `evenhub pack … --sdk-ver 0.0.16` → `artifacts/stagehand-0.1.0.ehpk` (168,293 bytes) |
| Docker image | ❌ Not built | Docker is not installed on this machine; Dockerfile/compose written but untested |

## Commands and outcomes

```text
$ STAGEHAND_PLUGIN_SERVER_URL=http://192.168.1.4:8787 npm run check          # exit 0
  typecheck (all workspaces)                                                    → no errors
  lint (eslint .)                                                               → no problems
  vitest run                                                                    → Test Files 19 passed (19), Tests 303 passed (303)
  build: shared → hub (vite) → server (esbuild) → extension (esbuild)           → ok
  package: extension zip + Even Hub .ehpk                                       → ok
  node scripts/verify-artifacts.mjs
    OK   Extension unpacked manifest: apps/extension/build/manifest.json (1081 bytes)
    OK   Extension service worker: apps/extension/build/background.js (485745 bytes)
    OK   Extension content script: apps/extension/build/content.js (16051 bytes)
    OK   Dashboard build: apps/hub/dist/index.html (818 bytes)
    OK   Server bundle: apps/server/dist/main.js (127399 bytes)
    OK   Server migrations: apps/server/dist/migrations/001_init.sql (4792 bytes)
    OK   Extension ZIP: artifacts/stagehand-extension-0.1.0.zip (122513 bytes)
    OK   Even Hub package (.ehpk): artifacts/stagehand-0.1.0.ehpk (168293 bytes)
```

Per project (`npx vitest run --project <name>`): shared 19 · server 99 · extension 118 · hub 67 → **303 passed, 0 failed**.

Update 2026-11-29 (accounts, Sign in with Google, app devices — server and shared contract only; the full
`npm run check` above was **not** rerun, and the hub has not been adapted to the new sign-in yet):

```text
$ npx vitest run --project server      → Test Files 8 passed (8), Tests 136 passed (136)
$ npx vitest run --project shared      → Test Files 3 passed (3), Tests 36 passed (36)
$ npx tsc -p apps/server/tsconfig.json --noEmit      → no errors   (same for packages/shared, apps/hub, apps/extension)
$ npx eslint apps/server packages/shared             → no problems
$ npm run build -w apps/server                       → ok
```

Built-bundle smoke test of the new sign-in (scratch DB, `127.0.0.1:8911`, no Google client, `STAGEHAND_PUBLIC_URL`
set to an HTTPS host): the startup log contained one setup code and the public URL; `GET /api/auth/methods` →
`{"google":false,"setupCode":true}`; `POST /api/auth/setup-code` with the logged code → a `plugin` token with a
`clientId`; `GET /api/me` → `"role":"app"`; `GET /api/google/status` → `"redirectReachable":"public_https"`;
`POST /api/auth/google/start` → 503 `google_not_configured`; the token did not appear in the log.
`scripts/simulator-e2e.mjs` and `scripts/browser-smoke.mjs` were not rerun for this change (they open the simulator window / Edge on
ports that were off-limits while other work was running); they use only `owner-login`, `pairing-codes` and `pair`, which are unchanged.

Built-bundle smoke test: `node apps/server/dist/main.js` with a scratch DB → `GET /api/health` → `{"ok":true,…,"ai":{"mode":"fallback",…,"reason":"No ANTHROPIC_API_KEY configured — deterministic rules only"}}`; `dist/bootstrap.js` printed a login code that `POST /api/auth/owner-login` accepted.

## What the automated tests cover (selection)

- **Adapters (Meet and Zoom each):** normal and grouped messages (author/time inherited), repeated DOM mutations, whole
  chat-list rerender, identical text from different authors, genuine repeats by one author, private/DM exclusion
  (Zoom), ambiguous scope skipped and counted, unsupported layout, missing chat panel, self messages excluded,
  history skipped on start, idempotent double injection, stop by capture id.
- **Extension service worker logic:** bounded queue + dropped count, dedupe across retries, 413 batch splitting,
  backoff schedule, wrong tab / wrong capture id / wrong sender rejected, workshop mismatch drops entries.
- **Intelligence:** differently worded audio complaints → one alert, count 3 computed in code; evidence ids exactly the
  ingested messages; one person repeating ≠ several people; rolling window; negation/recovery ("audio is fine",
  "I can hear now", "not stuck anymore") never raise failures and are reported as "N now say it works"; audio vs
  screen and 403-deploy vs npm-EACCES kept separate; alert updated in place (same id, revision++); acknowledged
  cluster doesn't reappear; recurrence after cooldown with new evidence (new id, recurrence 1); session problems beat
  questions for focus; chatter → no alerts; repeated question escalation; AI grouping with validated labels (URL
  stripped); invalid AI output → labelled fallback; AI timeout → labelled fallback; prompt injection inert (invented
  ids discarded, no timer/session change).
- **Timer (controlled clock):** pause/resume, overtime, section advance, revisit, explicit extension doesn't extend
  the workshop, refresh reproducibility, client clock skew, end, invalid transitions, milestones once per visit,
  none while paused; also via HTTP actions + `tick()`.
- **Auth/security:** owner code single-use + expiry; pairing code expired / reused / wrong kind; code typed without
  dash; redemption rate limit (429); only owner mints codes; session id alone ≠ auth; extension can't read; plugin
  can't ingest, delete or reach another workshop; revoked token 401; revoked plugin's WebSocket closed (4401);
  unauthorized WS hello (4401) and foreign workshop (4403); 413 payload limit; >100 messages rejected; private /
  ambiguous scope rejected server-side; chat text returned only as JSON data.
- **Integration:** ingestion → classification → WS snapshot → acknowledgement from the plugin token → desktop sees it →
  persisted; plugin render report → `alert_to_render` metric; duplicate delivery; session isolation for a new run;
  idempotent actions; saved questions save/defer/reopen/answer + export; **server restart** on a real SQLite file
  keeps session, timer and alerts; migration 002 removes old demo/replay data; no replay endpoint exists.
- **Hub UI / glasses renderer (fake bridge):** startup uses `createStartUpPageContainer`, timer ticks only
  `textContainerUpgrade`, layout change → `rebuildPageContainer`, SDK limits (≤12 containers, one event-capture,
  names ≤16, list ≤20×64, text ≤1000), click with missing `eventType`/index, scroll never acts, home double-tap →
  `shutDownPageContainer(1)`, elsewhere → home, new alert focuses once, failed render reported, FOREGROUND_ENTER
  refresh; detection ignores the SDK bridge without the host transport; onboarding, controls, evidence escaping of
  `<script>`, saved questions, unreachable server, 401 re-pair, 409 conflict, OFFLINE vs quiet; launch-param pairing
  incl. stale token.

## Official Even Hub simulator run

`node scripts/simulator-e2e.mjs` (last run 2026-11-27 16:5x UTC, `docs/simulator-run.json`):
server (tsx) + hub dev server (Vite) + `evenhub-simulator 0.9.5 --automation-port 9898`, plugin paired by URL
params, chat injected through the **real extension ingestion endpoint** with an extension token (author names
prefixed `Test`), glasses input via `POST /api/input`.

| Step | Result | Screenshot (simulator framebuffer) |
| --- | --- | --- |
| Plugin connects; reports `renderMode: sdk`, `lastRenderOk: true`, model `g2` (simulator's hardcoded profile) | ✅ | `01-home-ready.png` |
| Start → countdown, section, cue; capture heartbeat → "Chat: live" | ✅ | `02-home-running.png` |
| 3 audio complaints → "Audio issue · 3 people / 3 participants report no sound." + quotes | ✅ | `03-alert-audio.png` |
| Tap (Acknowledge) on glasses → server alert `acknowledged`, focus cleared | ✅ | `04-home-after-ack.png` |
| Deploy-403 blocker → "Blocker: Shared blocker · 3 people" | ✅ | `05-alert-blocker.png` |
| Scroll down + tap (Save question) → saved question with evidence, alert acknowledged | ✅ | `06-home-with-question.png` |
| Paused from the phone → "Paused · … left" with a Resume action | ✅ | `07-home-paused.png` |
| Server process killed (all sockets drop) and restarted on the same DB → plugin reconnects, new screen-share alert rendered | ✅ | `08-during-disconnect.png`, `09-after-reconnect-alert.png` |
| Double-tap on alert page → home | ✅ | `10-home-after-back.png` |
| Double-tap on home → `shutDownPageContainer(1)` | 🟨 call made (glasses framebuffer cleared); the system exit dialog itself is not part of the glasses screenshot, so its appearance is unverified | `11-root-double-tap-exit-dialog.png` (blank) |

Simulator console: one expected `401 /api/me` (stale token from a previous run in the simulator's persistent
storage, correctly replaced by the new pairing). The simulator is not an emulator (no BLE timing, not pixel-exact).

## Latency (measured, healthy local setup, single PC)

| Measurement | Value | Notes |
| --- | --- | --- |
| Capture → alert (server, `capture_to_alert`) | p50 0–1 ms, max 1 ms (n=3) | extension observation time mapped to server clock → alert raised; rules path, same machine |
| Alert raised → plugin reports SDK render (`alert_to_render_sdk`) | p50 ~212–215 ms, max 241 ms (n=3 per run) | upper bound: WS push coalescing (≤200 ms) + bridge calls + status report |
| First complaint POST → render confirmed on simulator | 320–333 ms | includes posting 3 messages sequentially |

These are local numbers (server, hub and simulator on one PC). Real-world latency adds extension batching (immediate
flush), Internet RTT, phone WebView and BLE to the glasses — unmeasured without hardware. Blockers/questions with AI
enabled add the 1.2 s debounce plus model latency (unmeasured: no key).

## Browser smoke (`node scripts/browser-smoke.mjs`, Edge 158 headless)

- Extension service worker `chrome-extension://…/background.js` started; popup rendered.
  (Note: Google Chrome 158 refuses `--load-extension` on the command line; Edge accepts it. Manual "Load unpacked"
  works in both.)
- Dashboard served by the server at `/`; onboarding and live views rendered at desktop and phone sizes with scripted
  test chat sent through the extension ingestion API → `docs/screenshots/dashboard-*.png`, `phone-*.png`.

## Bugs found and fixed during verification

1. In a plain browser the SDK's `waitForEvenAppBridge()` resolves immediately, so the desktop dashboard believed it
   was driving glasses ("Glasses: Render failed"). Detection now requires the `flutter_inappwebview` host transport
   (verified present in the simulator).
2. A stale stored token could win over a fresh `?pair=` code and race the live connection; launch pairing now
   validates the stored token and completes before connecting.
3. Glasses render reports made before the live socket opened were lost; the latest report is re-sent on connect.
4. Phone layout overflowed horizontally because of the section nav; fixed.
5. WebSocket close handlers could touch a closed DB during shutdown; guarded.

## Versions

| Component | Version |
| --- | --- |
| Node / npm | 22.14.0 / 10.9.2 |
| TypeScript / vitest / eslint | 6.0.3 / 5.1.2 / 10.x |
| Fastify / zod / @anthropic-ai/sdk | 5.12.8 / 4.6.7 / 1.14.0 |
| React / Vite / esbuild | 19.3.1 / 8.4.0 / 0.28.2 |
| @evenrealities/even_hub_sdk | 0.0.16 (pinned) |
| @evenrealities/evenhub-cli | 0.2.0 (pinned) |
| @evenrealities/evenhub-simulator | 0.9.5 (pinned) |
| SQLite (node:sqlite) | 3.47.2 |
| Microsoft Edge (smoke check) | 158.0.4370.45 |
