# Blockers (genuine missing access / credentials / hardware)

Everything else in the brief is implemented, tested and packaged. These items need something that was not
available overnight. Each has the minimal steps to finish it.

## 1. Live Google Meet verification of the chat adapter

**Missing:** a controlled Google Meet meeting (a Google account that can host, plus a second participant —
another account or an incognito guest).

**Why it matters:** the Meet selectors in `apps/extension/src/adapters/selectors.ts` are modelled from public
knowledge of Meet's DOM and are marked UNVERIFIED. They are tested only against synthetic fixtures.

**Steps (≈15 min):**
1. `npm run build -w apps/extension`; load `apps/extension/build` unpacked; pair it (README → Browser extension).
2. Host a Meet; join from a second account/browser profile; open the chat panel on the host.
3. Popup → choose the Meet tab → Start capture. Send from the guest: `no sound`, `can't hear you`, `audio gone`.
4. Expected: popup "Capturing", dashboard "Chat capture: Live", an "Audio issue · 2–3 people" alert.
5. If the popup shows `unsupported_layout` or nothing arrives: in DevTools on the host tab inspect a chat message
   and update the Meet entries in `selectors.ts` (follow "Re-verifying selectors against a live controlled
   meeting" in `apps/extension/README.md`). Save a sanitized copy of the chat panel HTML into
   `apps/extension/test/fixtures/dom/` and add a test, then rerun `npx vitest run --project extension`.

## 2. Live Zoom Web App verification of the chat adapter

**Missing:** a controlled Zoom meeting joined through the **Web App** (`app.zoom.us/wc/...`), with a second
participant able to send both an "Everyone" and a "Direct message".

**Steps (≈15 min):** as above with a Zoom meeting joined via "Join from your browser". Additionally send one
direct message to the host and confirm the popup's "skipped private" counter increases and the server never
receives it (`GET /api/sessions/<sid>/messages` as owner). Update Zoom selectors if needed.

## 3. Real AI classification (Anthropic)

**Missing:** an `ANTHROPIC_API_KEY` (none on this machine; per the brief, no other locations were searched).

**Steps (≈5 min):**
1. Put `ANTHROPIC_API_KEY=...` in `.env` (server-side only). Optionally set `STAGEHAND_AI_MODEL`.
2. Restart the server; the dashboard status bar should show **AI: AI on**.
3. In a live test meeting, have three people post differently worded versions of the same error (e.g. a deploy 403),
   and two people ask the same question in different words; alerts should say "Grouped by AI" with short labels
   (e.g. "Deploy fails with 403"). `GET /api/sessions/<sid>/snapshot` → `status.ai.tokensUsed` > 0.
4. Temporarily set an invalid key and restart to see the labelled "Rules (AI fallback)" status, then restore the key.
5. Record the observed latency for blocker alerts (debounce 1.2 s + model time) in TEST_RESULTS.md.

## 4. Physical Even G2 glasses and the Even Realities phone app

**Missing:** G2 hardware (and optionally the R1 ring) paired to a phone with the Even Realities app.

**Steps (≈20 min):**
1. Run the server reachable from the phone: same Wi-Fi → `http://<PC-LAN-IP>:8787` (allow Node in Windows
   Firewall for private networks) or an HTTPS tunnel (`cloudflared tunnel --url http://localhost:8787`).
2. Dev sideload: `npm run dev:hub` then `npx evenhub qr --url "http://<PC-LAN-IP>:5173/?server=http://<PC-LAN-IP>:8787"`
   and scan in the Even app; or package with `STAGEHAND_PLUGIN_SERVER_URL=<url> npm run package -w apps/hub`.
3. Pair the phone with a plugin code (dashboard → Pairing → Even Hub phone plugin).
4. Check on the glasses: home countdown/cue legible; list shows two action rows; tap/scroll/double-tap behave as in
   the simulator; root double-tap shows the system exit dialog and cancelling it returns to Stagehand; lock the
   phone for a few minutes and confirm the plugin recovers on foreground (fresh snapshot). The status bar should show
   **Glasses: Rendering** only after the plugin reports an SDK render.
5. Note in TEST_RESULTS.md: font fit of 44-char lines, list row height, input event shapes (tap on `listEvent`
   vs `sysEvent`), and whether `ws://` needs its own network-whitelist entry in `app.json` (the docs describe the
   whitelist by origin; the package currently whitelists only the `http(s)` origin).

## 5. Docker image build (optional)

**Missing:** Docker on this machine. `Dockerfile` and `docker-compose.yml` are written but were not built.
**Steps:** `docker compose build && STAGEHAND_DOMAIN=localhost docker compose up` → open `https://localhost`,
then `docker compose exec stagehand node --disable-warning=ExperimentalWarning dist/bootstrap.js`.

## Intentionally not done (authorization, not access)

- No Even Hub store submission, `evenhub create/upload`, beta-tester invitations or hackathon submission.
- No public deployment. The GitHub repository was created **private**.
- No messages sent to real meeting attendees; sending resource links into meeting chat (optional feature) was
  not implemented because posting into Meet/Zoom chat cannot be validated without a controlled live meeting.
