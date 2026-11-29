# Stagehand — progress / checkpoint log

This file exists so work survives context compaction. Update after every milestone.

## Plan (short)

1. Verify platform assumptions (DONE): Even Hub SDK 0.0.16 types read from `node_modules`, CLI 0.2.0 (`evenhub pack <manifest> <project> -o x.ehpk`), simulator 0.9.5 (Windows binary, `--automation-port` control plane with `/api/screenshot/glasses` and `/api/input`).
2. Scaffold npm-workspaces TypeScript monorepo (DONE).
3. `packages/shared`: zod schemas for every entity + API/WS contract, pure timer, text normalisation, dedupe keys, clock-offset math, glasses layout text formatting.
4. `apps/server`: Fastify 5 + `node:sqlite` (no native build) + migrations, owner bootstrap, pairing codes → scoped tokens, ingestion + dedupe, rules engine, Anthropic structured-output classifier with labelled deterministic fallback, cluster/alert state machine, timers + milestones, saved questions, WebSocket snapshots, replay scenarios, metrics.
5. `apps/extension`: MV3, programmatic injection on Start, Meet + Zoom Web App adapters with centralised selectors, SW with persisted queue, alarms-based retry, popup.
6. `apps/hub`: Vite + React phone/desktop UI; glasses renderer using the real SDK (`waitForEvenAppBridge`, `createStartUpPageContainer`, `rebuildPageContainer`, `textContainerUpgrade`, `onEvenHubEvent`, `shutDownPageContainer(1)`); labelled dev preview when no bridge.
7. Tests (vitest; jsdom for adapters + UI), simulator automation run with screenshots.
8. Packaging: extension zip, `.ehpk`, Dockerfile.
9. Docs: README, ARCHITECTURE, TEST_RESULTS, BLOCKERS, DEMO, HANDOFF.
10. Push to a new private GitHub repo (owner asked: micro-commits + push; NO hackathon submission, NO store publishing).

## Key decisions

- Single workspace monorepo at repo root (directory was empty).
- `node:sqlite` (Node ≥22.13, unflagged) instead of better-sqlite3 to avoid native compilation on Windows.
- Live delivery = WebSocket that pushes full authoritative snapshots (small) with a monotonically increasing `revision`; clients never need incremental replay — reconnect ⇒ fresh snapshot.
- Auth = bearer tokens (hashed at rest). CORS can therefore be permissive without credentials.
- Session-problem threshold default 2 distinct authors / 45 s; shared blocker 3 / 45 s; repeated question 2 / 300 s. All configurable per workshop.
- AI = Anthropic Messages API via `@anthropic-ai/sdk` `messages.parse` + zod output format, model configurable (`STAGEHAND_AI_MODEL`, default `claude-opus-5-5`, effort `low`). Without a key the system is in visible "deterministic fallback" mode.
- Meet has no in-call private chat (as of research); Zoom private/DM messages are skipped; ambiguous scope skipped and counted.
- Teacher's own messages ("You") are excluded.
- Optional "send resource link into chat" NOT implemented as sending: cannot be validated against live platform DOM (would violate the brief).

## Status

- [x] repo scaffold
- [x] shared (19 tests)
- [x] server (70 tests: rules, intelligence, security, ws, integration, restart, replay); built bundle smoke-tested; Dockerfile/compose written (docker not installed → image unbuilt)
- [x] extension (83 tests, loads in Edge)
- [x] hub + glasses (51 tests)
- [x] simulator verification (scripts/simulator-e2e.mjs)
- [x] packaging (zip + ehpk)
- [x] docs (README, ARCHITECTURE, TEST_RESULTS, BLOCKERS, DEMO, HANDOFF)
- [x] GitHub push (private repo mikelord007/stagehand-g2)

## Checkpoint log

- 21:55 server done. Extension + hub built by background subagents (they commit only their own dirs). Next: integrate, run simulator via automation port, packaging, docs.
- Gotcha: backslash-u escapes I type in file contents get turned into literal characters; use String.fromCharCode in source instead.
- 22:35 all deliverables done; npm run check green (223 tests). Server left running on :8787 (apps/server/data). Remaining = BLOCKERS.md (live Meet/Zoom, real AI key, physical G2, docker).
- 2026-11-29 demo/replay mode removed at the owner's request (endpoint, Demo tab, REPLAY/DEMO labels, fixtures package; migration 002 drops old replay data). Simulator e2e now restarts the server for the reconnect check. 224 tests green. Next: Google Calendar + workshop context (owner request).
- 2026-11-29 Google Calendar import + materials + Claude answer drafts + approved posting via extension outbox. 303 tests green; simulator e2e + browser smoke pass. Unverified: real Google OAuth, real Claude, live chat posting.
