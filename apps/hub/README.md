# Stagehand hub (`apps/hub`)

One Vite + React 19 + TypeScript app with three roles that share all client code:

1. **Desktop host dashboard**: served by the Stagehand server at `/` (same origin) from `apps/hub/dist`, or by Vite in development.
2. **Phone UI inside the Even Hub plugin**: the same app, mobile-first (touch targets of at least 44 px). Covers pairing, connection status and controls.
3. **Glasses renderer** (`src/glasses/`): runs in the phone WebView and draws the G2 display through the Even Hub SDK.

## Screens and layout

The owner has five tabs, the phone four: **Live**, **Questions**, **Plan** (the agenda, then the materials), **Calendar** (owner only) and **Settings** (AI and alert settings, plus the **Devices** and **Data** sections). It is one `<nav>`: a top row on desktop, a fixed bottom tab bar (safe-area aware) at 720 px and below.

- **Status line.** One quiet line under the header. When chat, server, AI, phone and glasses are all fine it reads "All set" and "Chat live, glasses on". Otherwise only the items that need attention appear as chips ("Chat: not connected", "AI: rules only", "Phone: not paired", "Glasses: preview only"). Pressing the line opens the full six-item detail from `status.ts`. Materials are informational (a chip only when reading them failed), and an unconfirmed glasses render is implied while no phone is connected. `summariseStatuses` in `status.ts` holds these rules.
- **Live.** The timer is the hero. The controls are one contextual button (Start workshop / Pause / Resume / Start a new run) and **Next section**; **More** holds Previous section, End workshop (confirmed) and the add-time buttons, with the hint that adding time to a section does not move the workshop end. On desktop (1000 px and up) the timer, controls and glasses preview sit left and the alerts right.
- **Alert card.** Title and people count, one line of body, the latest two messages ("Show all N"), then the actions: **Acknowledge**, **Save question**, **Dismiss**. While a draft answer waits, **Post to chat** is the one primary action (with Save question, Skip answer and Dismiss beside it) and Acknowledge returns once the draft is posted or skipped. Provenance (grouped by AI / Rules / Rules (AI fallback), first seen, the display-name note, the draft's sources) is in a **Details** disclosure; an AI-fallback alert also carries a visible "Rules (AI fallback)" tag.
- **Settings save by themselves.** A change is sent 600 ms after the last edit (`patchWorkshop` with `expectedRevision`), and immediately if the screen is closed first. The header says "Saving…", "Saved" or "Not saved"; a 409 shows "Settings were changed elsewhere" with **Reload settings** and is not retried. Out-of-range numbers are not sent.
- **Onboarding** is one column of steps with one primary action each. When the app is served by the Stagehand server itself (the stored server URL is this page's origin and `/api/health` answers), the "Connect to server" step is skipped; **Change server** brings it back.

**Phone layout (720 px and below).** 16 px gutters and vertical steps of 12, 16, 24 and 32 px; every control is at least 44 px tall and form fields use 16 px text, so iOS does not zoom. In the header the mark stands in for the wordmark and the workshop picker takes the rest of the row (a paired phone shows the title, up to two lines). Status chips wrap in even rows with the details toggle at the right. The Questions filter is a full-width control of three equal segments. In an alert the main action fills the row and the quiet ones share the next. The alert sensitivity sentences ("Alert when 3 people report it within 45 seconds") become two labelled fields per rule on one grid; the inputs keep the same accessible names. Pairing cards, device rows and the destructive rows in Data stack, and the page ends with the tab bar's height plus the bottom safe-area inset.

**Logo.** Three strips of spike tape (the tape a stagehand puts on the stage floor to mark positions) laid as an S: solid shapes in cue green, ink and amber, no outlines. The standalone file is `public/logo.svg` (served at `/logo.svg`; it switches to the dark-scheme colours by itself). The same drawing is the `Logo` component in `src/components/ui.tsx` (coloured by the CSS tokens), the inline favicon in `index.html`, and the extension icons, which `apps/extension/scripts/build.mjs` rasterises on a paper tile.

Design tokens (paper, ink, one cue green, amber for attention, red for over time and errors; light by default, dark through `prefers-color-scheme`) are at the top of `src/styles.css`. Fonts are bundled with the app (`@fontsource-variable/bricolage-grotesque` for the clock and headings, `@fontsource-variable/hanken-grotesk` for everything else), because the phone WebView cannot reach a font CDN. Motion is limited to a 180 ms fade on tab change, opening disclosures and alerts arriving or leaving, and is off under `prefers-reduced-motion`.

The glasses show one thing at a time. The default home page has the workshop countdown, the current section's time left or overtime, and a short teaching cue. When the server picks a new focus alert, the glasses switch to one alert ("Audio issue · 4 people"). The teacher acknowledges, saves or dismisses it with a scroll and a tap.

## Pair once: devices follow the active workshop

The chat-capture extension and the phone plugin are paired **once to the owner's account**, not to a workshop. They follow the owner's *active* workshop: the most recently started run that is running or paused; otherwise the workshop the owner last created, imported or selected; otherwise the newest one. A teacher running several workshops a day never re-pairs.

- **Settings → Devices** (owner): "Pair once. Devices follow whichever workshop you start." Codes come from `POST /api/pairing-codes {kind}`, the device list from `GET /api/clients` (kind, label, last seen, expiry, Revoke). The section works even when the open workshop has no run.
- **Owner switches workshop** (onboarding pick or create, calendar import or "Switch to this workshop"): `Hub.updateConfig` sees the owner's `workshopId` change and fires `POST /api/active-workshop {workshopId}`. A failure shows an error toast; the dashboard switches anyway.
- **Follow line** (owner, in Settings → Devices, and under the Live controls only while the devices follow a different workshop): "Your extension and phone follow: <title>", from `GET /api/active-workshop`. It is refetched on start, on resume, after a switch and whenever the open run's status changes. When devices follow a different workshop, the dashboard looks that workshop up. If it has a running or paused run, the line adds "it is running live, so they stay with it until that run ends or you start this one".
- **Phone (role `plugin`)**: needs no workshop of its own (`isReady` = server + token + role). The socket `hello` carries the stored workshop or `''`, and the server ignores it. When a snapshot for another workshop arrives, the hub adopts it quietly: `workshopId`/`workshopTitle` are updated and persisted without reconnecting. The glasses controller resets its view (home, no flash or focused alert). The HTTP refresh asks `GET /api/active-workshop` before loading a summary. On a 404 for a stale workshop it looks the active one up again once.
- **No workshop yet**: the server sends `{type:'no_workshop'}`. The phone shows "Waiting for a workshop" ("Create or import one on your computer"), with no error banner. The glasses keep the connecting page layout, with the body "Waiting for a workshop. Create or import one on your computer.", so only the text is upgraded and no new SDK calls are made. The next snapshot leaves this state.
- **Onboarding** (owner): the "Pair the extension" and "Connect the phone" steps are marked ✓ and collapsed ("Already paired: <names>", with an optional "Pair another…") when the account already has a non-revoked, unexpired device of that kind. No code is generated then. A phone can pair (by code or `?pair=`) while the owner has no workshop.
- Deleting a workshop leaves paired devices paired; they follow the next workshop.

## Calendar, materials and answer drafts

- **Calendar tab** (owner dashboard only; hidden for a paired phone). The tab has three states:
  - *Not configured* (`GET /api/google/status` → `configured: false`). It lists the server setup steps: create a Google Cloud OAuth client of type "Web application", enable the Calendar and Drive APIs, add the shown `redirectUri`, set `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` in the server `.env`, then restart the server.
  - *Not connected*. A plain-language disclosure (read-only access; event text, materials and linked pages go to Anthropic's Claude; nothing is created or posted without approval) and **Connect Google Calendar**. A tab is opened inside the click, so popup blockers allow it, and is then pointed at the `authUrl`. A fallback link is shown too. The status is polled every 3 s, and also on window focus, until it reports connected.
  - *Connected*. Shows the account, last scan, last error and Disconnect (with confirmation). **Scan calendar** (`POST /api/calendar/scan`, 90 s client timeout) shows an in-progress note with elapsed seconds. Suggested workshops come first and show the time in local time, a Meet/Zoom badge, attendees, Claude's confidence and reason, and the proposed agenda. **Edit agenda** reuses `AgendaForm`. **Create workshop** imports the event and switches the dashboard to the new workshop (Live tab). It sends `proposal` only if the agenda was edited. Created events can be switched to. Not-workshop, ignored and not-yet-analysed events sit in a collapsed "Other events" section, with "Create workshop anyway".
- **Materials** (the second half of the Plan tab; owner edits, phone views). Shows the context status, the sources (kind, title, link, manual or from the calendar, failed/skipped with reason), Add link, Add note, Remove, Rebuild, and Claude's brief (collapsible). It refetches `GET /api/workshops/:wid/context` whenever `snapshot.context` changes. The status detail has a quiet "Materials" item ("2 sources", "None", "Reading…"). It is informational and is not part of the onboarding connection test.
- **Answer drafts** (alert card and "Questions from chat"):
  - States: drafting → ready. A ready draft is an editable textarea (≤500, with a counter), **Post to chat** and **Skip answer**. `approve_answer` carries `text` only when the teacher changed it.
  - Then posting ("waiting for the browser extension…") → posted ("Posted in meeting chat"), or post_failed (reason + **Try again**).
  - no_answer and failed are shown quietly.
  - With no draft, the materials ready and AI on, question, blocker and repeated-question alerts get a small **Draft an answer** (`request_answer`).
  - Nothing is ever approved automatically.
- **Glasses.** `buildGlassesPage` adds "Post answer to chat" / "Skip answer" for a ready draft. The controller sends `approve_answer` (never with text) or `skip_answer` for the focused alert and stays on the alert page. The transient footer reads "Done: Answer sent to chat queue", because approval only queues the answer. The shared footer later shows "Answer posted in chat" once the extension confirms.
- **Settings.** The "Draft answers from your materials" switch (`draftAnswers`, needs AI). The AI disclosure is behind "What is sent to the AI?" (and shown in full in onboarding); it covers calendar events, Drive materials and web links being sent to Anthropic.

## Development

```bash
npm install                      # from the repo root
npm run dev -w apps/hub          # Vite on http://0.0.0.0:5173
VITE_SERVER_URL=http://localhost:8787 npm run dev -w apps/hub   # optional: pre-fill the server URL
npm run build -w apps/hub        # tsc --noEmit + vite build → apps/hub/dist (served by the server)
npx vitest run --project hub     # tests (jsdom, pinned jsdom 29 via test/jsdom-environment.ts)
npx tsc --noEmit -p apps/hub && npx eslint apps/hub
```

`node scripts/ui-shots.mjs <ownerToken> <workshopId> <outDir> [serverUrl] [light|dark] [phoneWidths] [owner|plugin]` (run from the repo root) saves a desktop and a phone screenshot of every tab from a running server; `phoneWidths` is a comma list such as `360,390,430`, and `plugin` with a paired phone's token captures the four-tab phone view.

The server's CORS default is `*` and auth uses bearer tokens (no cookies), so the Vite dev origin can call a server on another port.

### Launch URL parameters (automation / sideload)

- `?server=<url>` pre-fills the server URL, but only if this device is not paired yet.
- `?server=<url>&pair=<PLUGIN-CODE>` redeems a **plugin** pairing code automatically (`POST /api/pair`, label "Even plugin"), saves the token and opens the live view. The returned workshop may be `null` (the owner has none yet); the phone then waits for one. If a still-valid token is already stored for that server (checked with `GET /api/me`), `pair` is ignored; if the stored token is rejected (revoked / database reset) the code is redeemed. Pairing resolves before the live connection starts.

Both parameters are removed from the address bar with `history.replaceState`.

## The browser preview is labelled

Without the Even app bridge (a normal desktop browser), the Live screen shows a 576×288 green-on-black box captioned **"Browser preview, not real glasses"**. The caption is always visible. The box shows exactly the header, body, footer and menu text that `buildGlassesPage` (`@stagehand/shared`) produces. Under "Try the controls", buttons emulate Scroll up, Scroll down, Tap and Double-tap. Keyboard works too: arrows, Enter, and Backspace/Escape for double-tap. The preview runs the same `GlassesController` state machine as the real renderer.

The preview reports `renderMode: 'preview'` and never claims `sdk`. Only a plugin that reported `renderMode: 'sdk'` with `lastRenderOk: true` turns the status line and connection test to "Glasses rendering confirmed" (and lets the status line say "glasses on").

## Even Hub SDK integration (`@evenrealities/even_hub_sdk` 0.0.16, pinned)

| Concern | Implementation |
| --- | --- |
| Bridge detection | **Verified:** in a plain browser `waitForEvenAppBridge()` resolves immediately (and `getDeviceInfo()` returns `null`), so it cannot detect the Even app on its own. `detectBridge` first waits (≤2.5 s) for the `flutter_inappwebview` host transport that the Even app and the official simulator inject (confirmed present in simulator 0.9.5), then takes the SDK bridge. Otherwise → labelled preview mode. |
| First page | `createStartUpPageContainer` is called once. If it fails, the renderer tries `rebuildPageContainer` (a page may already exist after a WebView reload). Otherwise the failure is reported as `invalid`, `oversize` or `outOfMemory`. |
| Layout change (`layoutKey` differs: other page or menu items) | `rebuildPageContainer` |
| Text change (timer ticks every 1 s, counts) | `textContainerUpgrade` only for containers whose text changed. Never a rebuild. |
| Serialisation | All bridge calls go through one promise queue. While a render is in flight, newer pages coalesce, so only the latest page is sent next. |
| Failure | A non-zero create result or a `false` return sets `lastRenderOk=false`. The error is reported to the server (`client_status`) and shown on the phone. The next render does a full rebuild. |
| Input | `onEvenHubEvent`, handling `listEvent`, `textEvent` and `sysEvent`. See the gestures table below. |
| Lifecycle | `FOREGROUND_ENTER` → reconnect the socket, refetch the snapshot over HTTP, rebuild. `SYSTEM_EXIT` / `ABNORMAL_EXIT` → unsubscribe everything and stop networking. |
| Device | `getDeviceInfo()` + `onDeviceStatusChanged` → connectType, model, battery and wearing state, sent in `client_status`. |
| Storage | Config (server URL, token, role, workshop) is kept in `localStorage` and mirrored with `setLocalStorage` / `getLocalStorage`. |

### Page geometry (576×288, 4 containers)

| id | name | type | x,y,w,h | notes |
| --- | --- | --- | --- | --- |
| 1 | `hdr` | text | 0,0,576,36 | status · total remaining, or alert headline |
| 2 | `body` | text | 0,36,576,124 | section / time left / cue, or alert body + 2 quotes |
| 4 | `menu` | list | 0,160,576,98 | `isEventCapture: 1`, select border on, up to 20 items of up to 64 chars; 2 rows visible |
| 3 | `foot` | text | 0,258,576,30 | `textColor: 2`; chat/AI status, or "Sending…" / "Done: Acknowledged" / "Failed: …" |

Every page passes `validateSpec` before sending. The checks: at most 12 containers, at most 8 text containers, exactly one event-capture container, names of at most 16 chars, unique ids and names, everything inside the canvas, text of at most 1000 chars, and list items within limits.

### Gestures

| Gesture | Result |
| --- | --- |
| Scroll (list) | Moves the native selection. Scroll events never trigger actions. |
| Tap | Runs the selected menu item. Protobuf drops zero values, so a click often arrives as a `listEvent` without `eventType` and without `currentSelectItemIndex` (index 0). The simulator showed exactly this. Such a click is treated as CLICK and index 0, but only when the envelope carries no other type. `currentSelectItemName` is preferred when present. |
| Double-tap on home | `shutDownPageContainer(1)`: the system exit confirmation (never mode 0, no custom exit UI). Drawing pauses for up to 10 s so the app does not fight the system overlay. |
| Double-tap elsewhere | Back to home. |

Menu actions map to `POST /api/sessions/:sid/actions`. Each action gets a fresh `clientActionId` (`randomId`). Network failures are retried with the **same** id, so the server can deduplicate. After acknowledging, dismissing or saving an alert, the glasses return home.

When `snapshot.focusAlertId` changes to an id/recurrence the controller has not seen, the glasses switch to the alert page once. Count updates on the same alert do not take focus again. The glasses show only `focusAlertId`. Ordinary single questions stay on the phone or desktop in the "Questions from chat" list, unless `ordinaryQuestionsOnGlasses` is on.

## Simulator

```bash
npm run dev -w apps/hub
npm run simulate -w apps/hub                           # evenhub-simulator http://localhost:5173
# or, fully scripted (no typing): pair via URL and enable the automation API
node node_modules/@evenrealities/evenhub-simulator/bin/index.js \
  "http://localhost:5173/?server=http://localhost:8787&pair=ABCD-EFGH" --automation-port 9898
curl -o glasses.png localhost:9898/api/screenshot/glasses
curl -X POST localhost:9898/api/input -H 'content-type: application/json' -d '{"action":"down"}'   # up|down|click|double_click
curl localhost:9898/api/console
```

The `npx evenhub-simulator` bin link was not created in this install, so the scripts call the package's `bin/index.js` directly.

## Packaging (.ehpk) and sideloading

```bash
STAGEHAND_PLUGIN_SERVER_URL=http://192.168.1.20:8787 npm run package -w apps/hub
# → artifacts/stagehand-0.1.0.ehpk
```

`scripts/pack.mjs` does four things:

1. Builds with `VITE_DEFAULT_SERVER_URL` baked in and `base: './'`, into `apps/hub/build/plugin`.
2. Writes `.plugin/app.json`, whose `network` whitelist is exactly that server's origin. It requests no microphone, camera or location permission.
3. Runs the official CLI: `evenhub pack <manifest> build/plugin -o ../../artifacts/stagehand-<version>.ehpk --sdk-ver 0.0.16`.
4. Checks that the file exists and is not empty.

If `STAGEHAND_PLUGIN_SERVER_URL` is unset, the script prints a loud warning and uses the placeholder `http://192.168.1.100:8787`. It never runs `evenhub login`, `create` or `upload`.

QR sideload of the dev server: `npx evenhub qr --url http://<LAN-IP>:5173`. Add `?server=…&pair=…` to the URL to pair automatically.

### Network notes

- On the phone, `localhost` means the phone itself. Use the PC's LAN IP (same Wi-Fi) or an HTTPS tunnel.
- The plugin manifest whitelist must contain the server origin. Rebuild the package whenever the server address changes.
- `wss://` is used automatically for `https://` servers.

## Code map

```
src/
  main.tsx                 boot: fonts, Hub, launch params, bridge detection → SDK or preview runtime
  App.tsx                  shell: header, nav (top row / bottom tab bar), status line, banners, Live screen
  styles.css               design tokens (light + dark), type scale, every component style
  config.ts                persisted config + URL normalisation
  launchParams.ts          ?server=&pair= handling
  status.ts                Chat capture · Backend · AI · Plugin · Glasses status derivation, one-line summary
  api/client.ts            fetch wrapper (base URL, bearer, timeouts, typed ApiRequestError, zod-checked)
  api/live.ts              WebSocket: hello/ready/snapshot/pong/error, ping+ClockSync, backoff, stale detection
  store/hub.ts             app core: config, snapshot state, refresh, act() with idempotent retries,
                           active-workshop following (plugin adopts, owner posts)
  store/context.tsx        React bindings (useSyncExternalStore), 1 s server-clock ticker
  glasses/layout.ts        page → container spec + SDK limit validation
  glasses/input.ts         EvenHubEvent → gesture (click/double/up/down/foreground/exit)
  glasses/sdkRenderer.ts   create / rebuild / textContainerUpgrade, serial queue
  glasses/controller.ts    view state machine, auto-focus, action mapping, status reporting
  glasses/runtime.ts       detectBridge, SDK wiring (events, device, storage), preview sink
  components/StatusBar.tsx StatusLine (summary, chips, detail disclosure) and the connection banner
  components/Timer.tsx     countdown hero, agenda strip, session controls with the More menu
  components/Alerts.tsx    alert cards incl. AnswerPanel (draft → approve / skip / retry)
  screens/                 Onboarding, Questions, Plan (Agenda + Materials), Calendar,
                           Settings (autosave; sections from Pairing.tsx = Devices and Data.tsx = Data)
scripts/pack.mjs           .ehpk packaging
scripts/smoke-e2e.ts       end-to-end smoke against a running server (fake recording bridge)
test/                      vitest + Testing Library (fake bridge, fake WebSocket, mocked fetch)
```

## Verification status (honest)

- Unit and UI tests pass (`npx vitest run --project hub`, 95 tests). Account-level pairing and active-workshop following (`test/devices.test.tsx`) are tested against mocked fetch and the fake WebSocket only, not yet against the real server. Calendar connect/scan/import, materials, answer approve/edit/skip/request and glasses approve/skip are tested against mocked fetch and the fake bridge only. They have **not** been run against the real server endpoints or real Google OAuth yet.
- They cover the renderer against a recording fake bridge, input quirks, focus rules, action mapping and idempotent retries, onboarding (including the skipped server step), controls and the More menu, escaping, the alert Details disclosure and fallback tag, questions, the status summary, settings autosave, the Settings sections per role, 401/409 handling and offline versus quiet.
- The redesigned screens were checked by eye in headless Edge at 1366 px and 390 px, light and dark, against a throwaway local server with scripted chat. The connected Google Calendar state (account, scan, suggestion cards) was restyled but could not be viewed that way, because the throwaway server has no Google OAuth client; only its tests ran.
- `scripts/smoke-e2e.ts` passed against the real `apps/server` (AI disabled, so deterministic rules only). Covered: pairing, the live socket, `client_status` recorded by the server, test chat sent through the extension ingestion API that raised an audio alert, a tap that acknowledged it, and a double-tap that called `shutDownPageContainer(1)`.
- **Simulator** (evenhub-simulator 0.9.5, Windows), auto-paired via `?server=&pair=`. The real SDK path rendered the home page, a Start tap, the live countdown, an audio alert from test chat, and scroll + tap → Dismiss → "Done: Dismissed". Screenshots came from `/api/screenshot/glasses`.
- **Not verified on physical G2 glasses or the Even app on a phone.** The simulator can differ from hardware. Font metrics, list row height and the exit-dialog behaviour should be checked on a device.

Simulator screenshots (evenhub-simulator 0.9.5, real SDK path) are in `docs/simulator/`.
