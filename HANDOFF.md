# Morning handoff

## TL;DR

Stagehand is built end to end and pushed to the **private** GitHub repo `mikelord007/stagehand-g2` (branch `main`,
micro-commits). `npm run check` passes: typecheck, lint, **303/303 tests**, all builds, extension ZIP, and the
`.ehpk` from the official CLI. The glasses UI was verified end to end on the **official Even Hub simulator**
(alerts, acknowledge/save by tap and scroll, section cue, reconnect). Still unverified: live Meet/Zoom chat
(selectors modelled, not live-tested), a real Anthropic API call (no key on this machine), and physical G2. Exact
steps are in [BLOCKERS.md](BLOCKERS.md). Nothing was published, submitted or publicly deployed.

## Shortest path to try it (≈5 minutes, no glasses needed)

A server is already running on this PC (see "What is running"). Open a terminal in the repo:

```powershell
cd C:\Users\manuj\code_barely_runs\even_hack_stagehead
npm run bootstrap                      # prints a single-use setup code (15 min)
```

1. Open http://localhost:8787 → paste the setup code → **Sign in** (with Google configured on the server:
   **Continue with Google**). The server address is not asked for when the server itself serves the app.
2. Create a workshop with your agenda, then **Start**.
3. Pair the extension (Settings → Devices → Pair the browser extension → Get an extension code), open a Meet or Zoom Web App test meeting with the chat panel
   open, choose that tab in the extension popup and press Start. Have someone post `no sound` / `can't hear you`.
4. See the real glasses rendering in the official simulator:
   ```powershell
   npm run dev:hub                    # second terminal, Vite on :5173
   # In the app: Settings → Devices → "Add another device" → Get a sign-in code, then:
   node node_modules/@evenrealities/evenhub-simulator/bin/index.js "http://localhost:5173/?server=http://localhost:8787&pair=<CODE>"
   ```
   Or run the whole scripted check: `node scripts/simulator-e2e.mjs` (uses its own ports and a throwaway DB).

## Artifact locations

| Artifact | Path |
| --- | --- |
| Extension (unpacked, load in `chrome://extensions`) | `apps/extension/build/` |
| Extension ZIP | `artifacts/stagehand-extension-0.1.0.zip` |
| Even Hub package (official `evenhub pack`) | `artifacts/stagehand-0.1.0.ehpk`, default server `http://192.168.1.4:8787` (this PC's Wi-Fi IP last night). Rebuild for another address: `$env:STAGEHAND_PLUGIN_SERVER_URL="https://…"; npm run package -w apps/hub` |
| App build (served by the server) | `apps/hub/dist/` |
| Server bundle | `apps/server/dist/` (`main.js`, `bootstrap.js`, `migrations/`) |
| Simulator screenshots + run log | `docs/screenshots/*.png`, `docs/simulator-run.json` |
| Browser smoke screenshots + log | `docs/screenshots/dashboard-*.png`, `phone-*.png`, `extension-popup-unpaired.png`, `docs/browser-smoke.json` |

`artifacts/` and the build folders are git-ignored. The ZIP and `.ehpk` are also attached to a private GitHub
release `v0.1.0-overnight` in the same repo.

## What is running

| Process | Port | Details |
| --- | --- | --- |
| Stagehand server (`node dist/main.js`, started hidden from `apps/server`) | **8787** (all interfaces) | DB `apps/server/data/stagehand.sqlite`; logs `apps/server/data/server.log` / `server.err.log`; AI = rules-only fallback (no key) |

Nothing else was left running (Vite, simulator and test servers were stopped).

**Stop:** find the PID with `netstat -ano | findstr :8787` and run `Stop-Process -Id <PID>`.
**Restart:** `npm run start -w apps/server` (production build) or `npm run dev:server` (watch mode). Add an
`ANTHROPIC_API_KEY` to `.env` (copy `.env.example`) first to turn AI on.

## Ports

| Port | Used by |
| --- | --- |
| 8787 | Stagehand server (API, WebSocket `/ws`, the app) |
| 5173 | Vite dev server for the hub (`npm run dev:hub`) |
| 9898 | Simulator automation API (only with `--automation-port 9898`) |
| 8796 / 8791 | Throwaway servers used by `scripts/simulator-e2e.mjs` (override with `SIM_E2E_SERVER_PORT`) / `scripts/browser-smoke.mjs` |

## What is finished

- Extension (MV3): Meet and Zoom Web App adapters with centralised selectors, explicit tab selection, Start/Stop,
  pairing with a per-server host permission, health indicators, persisted bounded queue (500), retry/backoff via
  alarms, dedupe, tab/session isolation, cleanup, private/ambiguous messages excluded, the teacher's own messages excluded.
- Server: accounts (Google sign-in or a setup code), device codes → revocable per-device tokens, rate limits, ingestion with dedupe and retention,
  rules + Claude structured-output grouping with validation, budget, timeouts and a labelled fallback, clusters with
  rolling windows, distinct-author thresholds and cooldown/recurrence, prioritised focus alert, timers with milestones,
  saved questions, idempotent actions, WebSocket snapshots, latency metrics, export,
  deletion, SQLite migrations.
- Hub: onboarding wizard, live controls, alert evidence, questions, agenda editor, sensitivity and AI settings with a
  disclosure, pairing/revocation, data deletion, a status bar with five independent states, responsive
  desktop and phone layouts, a G2 renderer using the real SDK, and a labelled browser preview.
- Google Calendar import (2026-11-29): Claude finds the workshops you teach on your calendar, reads the event,
  attached/linked Slides/Docs/Sheets/PDFs and linked web pages, proposes an agenda; one click creates the workshop.
  Its Materials (plus Claude's brief) ground suggested answers for repeated questions/blockers, which you approve on
  the glasses or phone; the extension then posts them into the meeting chat. Demo/replay mode was removed.
- Optional features: **export unresolved questions** is done. Sending links into the meeting chat and the done/stuck
  check-in were not built; sending can't be validated without a live meeting.

## Decisions I made for you

- npm workspaces at the repo root (the folder was empty). `node:sqlite` instead of a native SQLite module, so there's
  no build toolchain on Windows.
- Default thresholds: session problems 2 people / 45 s, shared blockers 3 / 45 s, repeated questions 2 / 5 min,
  acknowledge cooldown 2 min, dismiss cooldown 5 min. All are adjustable per workshop in Settings.
- Default AI model `claude-opus-5-5` at effort `low`, set in `STAGEHAND_AI_MODEL`. Obvious complaints never wait for
  the AI.
- Ordinary single questions stay off the glasses by default (quiet tech). A setting enables them.
- The GitHub repo is private. Nothing was published, deployed or submitted.

## Next steps (in order)

1. Add `ANTHROPIC_API_KEY`, then check blocker and repeated-question grouping in a test meeting (BLOCKERS §3).
2. Run a controlled Meet test and a Zoom Web App test, fixing selectors if needed (BLOCKERS §1–2).
2b. Create a Google OAuth client, connect your calendar and scan (BLOCKERS §3b); then test posting an approved answer
    into a live meeting chat (BLOCKERS §3c).
3. Sideload onto the phone and G2 (BLOCKERS §4).
4. Rebuild the `.ehpk` against your final HTTPS URL before sharing it with testers.
