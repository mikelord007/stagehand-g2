# Stagehand hub (`apps/hub`)

One Vite + React 19 + TypeScript app. There is no separate admin site and there are no roles: every signed-in instance of the app can do everything in its account.

1. **The app**: the phone UI inside the Even app's WebView (mobile-first, touch targets of at least 44 px), and the same app as a wide responsive layout in any browser. It is served by the Stagehand server at `/` from `apps/hub/dist`, packaged as an `.ehpk` with the server address built in, or served by Vite in development.
2. **Glasses renderer** (`src/glasses/`): runs in the phone WebView and draws the G2 display through the Even Hub SDK.

## Screens and layout

Every device has the same four tabs under the header: **Live**, **Questions**, **Materials** (the workshop's title and length, then what answers are drafted from) and **Calendar**. The header has the mark on the left, the workshop as its centred title (a tap opens the list of workshops in a bottom sheet, with **New workshop or calendar import** under it) and, on the right, a gear that opens **Settings** (AI and alert settings, plus the **Devices** and **Data** sections); there the header becomes a back arrow and the centred title. The Even app owns the bottom of the phone screen, so there is no bottom bar. All four labels fit at 360 px.

- **Status line.** One card at the top of Live. When chat, server, AI, phone and glasses are all fine it reads "All set" and "Chat live, glasses on". Otherwise only the items that need attention appear as chips ("Chat: not connected", "AI: rules only", "Phone: not paired", "Glasses: preview only"). Pressing the card opens the full six-item detail from `status.ts`. Materials are informational (a chip only when reading them failed), and an unconfirmed glasses render is implied while no phone is connected. `summariseStatuses` in `status.ts` holds these rules.
- **Live.** The timer card comes first: the state, the time left in the workshop (or the time over) as one large figure, on the yellow accent while the workshop runs. A workshop is timed as a whole. The controls are one contextual button (Start workshop / Pause / Resume / Start a new run; the dark ones sit in the bottom area of the screen) and **More**, which holds +5 / +10 min and End workshop (confirmed in a bottom sheet). Then the alerts and the glasses preview. When the workshop has an agenda, a quiet row under the timer shows **Now** (the current item) and the next one in grey, with two small buttons, Previous agenda item and Next agenda item (`prev_section` / `next_section`, disabled at the ends). Nothing in the agenda is timed.
- **Alert card.** Title and people count, one line of body, the latest two messages ("Show all N"), then the actions: **Acknowledge**, **Save question**, **Dismiss**. While a draft answer waits, **Post to chat** is the one primary action (with Save question, Skip answer and Dismiss beside it) and Acknowledge returns once the draft is posted or skipped. Provenance (grouped by AI / Rules / Rules (AI fallback), first seen, the display-name note, the draft's sources) is in a **Details** disclosure; an AI-fallback alert also carries a visible "Rules (AI fallback)" tag.
- **Settings save by themselves.** A change is sent 600 ms after the last edit (`patchWorkshop` with `expectedRevision`), and immediately if the screen is closed first. The header says "Saving…", "Saved" or "Not saved"; a 409 shows "Settings were changed elsewhere" with **Reload settings** and is not retried. Out-of-range numbers are not sent.
- **Setup** is one column of steps with one primary action each: **Sign in → Choose a workshop → Browser extension (optional) → Check the glasses → Start**. See "Signing in and setup" below.

**Layout.** The app follows Even Realities' companion-app guidelines (light mode only) and is built for a 393 px phone frame; a desktop browser shows the same column, centred. The page is grey with a 12 px margin and content sits in white cards (6 px radius, 16 px padding, no shadows). Rows of one group share a card with nothing between them; separate rows and side-by-side buttons are 6 px apart, cards of one subject and stacked buttons 12 px, different subjects 24 px. A small dark label sits above a card and a grey description under it. Buttons are 48 px tall and full width (36 px for the small ones, which keep a 44 px touch target): white by default, one dark button for the screen's main action (pinned to the bottom of the screen for Start workshop and the setup steps), red text for destructive ones, which ask again in a bottom sheet. Fields use the 8% shade with a 13 px label above. Type is Regular and Light only, at 24, 20, 17, 15, 13 and 11 px. The yellow accent marks an ongoing action (the running timer) and warnings; tags are grey or dark. Icons are pixel drawings on Even's 16-unit grid, shown at 24 px (`Icon` in `src/components/ui.tsx`).

**Logo.** Three strips of spike tape (the tape a stagehand puts on the stage floor to mark positions) laid as an S: solid shapes in ink and grey, no outlines. The standalone file is `public/logo.svg` (served at `/logo.svg`). The same drawing is the `Logo` component in `src/components/ui.tsx` (coloured by the CSS tokens), the inline favicon in `index.html`, and the extension icons, which `apps/extension/scripts/build.mjs` rasterises on a paper tile.

Design tokens (Even's text, background and shade colours; light only) are at the top of `src/styles.css`. Even's typeface, FK Grotesk Neue, is commercial and is used when the device has it; otherwise the bundled `@fontsource-variable/hanken-grotesk` is used, because the phone WebView cannot reach a font CDN. Motion is limited to a 150 ms fade on tab change and on alerts and toasts arriving, and a short rise for sheets; it is off under `prefers-reduced-motion`.

The glasses show one thing at a time. The default home page is one line: the time left in the workshop (or how far over it is). When the server picks a new focus alert, the glasses switch to one alert ("Audio issue · 4 people"). The teacher acknowledges, saves or dismisses it with a scroll and a tap.

## Signing in and setup

- **The server address is not asked for.** A package built with `VITE_DEFAULT_SERVER_URL` (`scripts/pack.mjs`) starts at sign-in without even a health check; so does the app when the Stagehand server itself serves it and `/api/health` answers. The "Server" step only appears when neither is true (Vite development, or the same origin does not answer). The sign-in step keeps a small **Change server** link for development.
- **Sign in** (`SignInStep` in `screens/Onboarding.tsx`) asks `GET /api/auth/methods` which buttons to show.
  - **Continue with Google** (when `google` is true) is the main action. `POST /api/auth/google/start` returns `authUrl`, which must open in the system browser, because Google refuses embedded WebViews. In a browser a blank tab is opened inside the click (so the popup blocker allows it) and then pointed at `authUrl`. Inside the Even app (bridge present) no blank tab is opened, only `window.open(authUrl)` once the address is known. Either way the screen shows "Waiting for you to finish in the browser…" with the link itself, **Copy link** (the address is shown to copy by hand when the clipboard is unavailable) and **Cancel**. The app polls `POST /api/auth/google/poll` every 2 s. `approved` signs in (token, device id, email, active workshop); `denied`, `expired`, HTTP 410 (already collected) and 401 (unknown request) show a plain message and **Try again with Google**; HTTP 429 and network errors keep waiting and check less often. Cancel, leaving the screen or choosing a code stops the polling, and a late answer of an abandoned attempt is ignored. The `pollSecret` lives in a closure only: it is never stored or shown.
  - **Use a setup code** (`POST /api/auth/setup-code`): the code the server prints on first start or with `npm run bootstrap`. It is the main action when the server has no Google client.
  - **Use a code from another device** (`POST /api/pair` with `kind: 'plugin'`): a code from **Settings → Devices → Add another device** on a device that is already signed in.
  - The device gets a name for the device list: "Phone (Even app)" inside the Even app, otherwise browser and system ("Chrome on Windows").
- **Choose a workshop.** Existing workshops are listed first. After a Google sign-in the calendar is already connected, so the suggested workshops of the first scan come next with **Create workshop** (the app waits for that first scan, up to a minute), and **Create one by hand** is a disclosure. Without a connected calendar the form comes first and the calendar import is the disclosure. An account that already has a workshop when a second device signs in skips this step.
- **Browser extension (optional).** One line on why it lives on the computer that runs the meeting, the pairing code with the server address the popup asks for, and **Skip for now**. With an extension already paired the step is ticked and no code is made.
- **Check the glasses** shows the separate live checks and the glasses confirmation; **Start** starts the workshop or opens the live view. There is no step for pairing the phone: the phone is just a signed-in device.
- **Older sign-ins keep working.** A stored config from before (with `role: 'owner'` or `'plugin'`) is read as is; the role is ignored and nobody is asked to sign in again. `GET /api/me` then tells the app its device id (`clientId`) and the account email.

## Devices follow the active workshop

Devices belong to the account, not to a workshop. Every one follows the account's *active* workshop: the most recently started run that is running or paused; otherwise the workshop last created, imported or selected; otherwise the newest one.

- **Following is the default.** The socket `hello` always carries `workshopId: ''`, also after a restart or a reconnect, whatever workshop id is stored: the stored id is only a hint for the first paint. When a snapshot for another workshop arrives, the hub adopts it quietly: `workshopId`/`workshopTitle` are updated and persisted without reconnecting, and the glasses controller resets its view (home, no flash or focused alert). The HTTP refresh asks `GET /api/active-workshop` before loading a summary; on a 404 for a stale workshop it looks the active one up again once.
- **Picking a workshop** (the switcher, the setup step, a calendar import or "Switch to this workshop") posts `POST /api/active-workshop {workshopId}`, so every device follows. If the answer names that workshop, this device keeps following. If another workshop is running live the server keeps that one active; then only this device shows the picked workshop, on a socket that names it (`HubState.following` is false), and frames of other workshops are ignored. As soon as the picked workshop becomes the active one (the other run ended, or this one was started) the socket goes back to following. A failed post shows an error toast and the workshop is shown here anyway.
- **Follow line** (in Settings → Devices, and under the Live controls only while the devices follow a different workshop): "Your devices follow: <title>", from `GET /api/active-workshop`. It is refetched on start, on resume, after a switch and whenever the open run's status changes. When the active workshop has a running or paused run, the line adds "it is running live, so they stay with it until that run ends or you start this one".
- **No workshop yet**: the server sends `{type:'no_workshop'}`. The app shows "No workshop yet" with **Create a workshop**, and no error banner. The glasses keep the connecting page layout with a waiting text, so only the text is upgraded and no new SDK calls are made. The next snapshot leaves this state.
- **Settings → Devices** lists every device of the account (`GET /api/clients`: label, kind, last seen, expiry) with this one first and marked **This device** (`clientId`). **Add another device** makes a one-time sign-in code (`POST /api/pairing-codes {kind:'plugin'}`), **Pair the browser extension** an extension code (`{kind:'extension'}`). Other devices can be revoked after a confirmation. **Sign out** (in "This device", next to the account email) signs out this device only (`POST /api/auth/logout`).
- **Glasses status** is reported (`client_status`) only by a device that has a row in the device list (`clientId`) and runs inside the Even app (bridge present). A browser preview never reports, so the "Phone" status means "the app in the Even app is connected", and a browser that is merely signed in does not count as the phone.
- Deleting a workshop leaves the devices signed in; they follow the next workshop.

## Calendar, materials and answer drafts

- **Calendar tab** (on every device). The tab has three states:
  - *Not configured* (`GET /api/google/status` → `configured: false`). It lists the server setup steps: create a Google Cloud OAuth client of type "Web application", enable the Calendar and Drive APIs, add the shown `redirectUri`, set `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` in the server `.env`, then restart the server.
  - *Not connected* (accounts that signed in with a code). A plain-language disclosure (read-only access; event text, materials and linked pages go to Anthropic's Claude; nothing is created or posted without approval) and **Connect Google Calendar**, which opens Google in the system browser the same way as sign-in (link and **Copy link** as the way out). The status is polled every 3 s, and also on window focus, until it reports connected. When Google would not accept the server's address (`redirectReachable` is `unsupported`, or `localhost` while the app runs somewhere else), the button is replaced by two plain sentences: the address cannot be used for Google sign-in from a phone, and what works instead (a public HTTPS address, or `http://localhost:<port>` opened once in a browser on the computer that runs the server).
  - *Connected*. Shows the account, last scan, last error and Disconnect (with confirmation). **Scan calendar** (`POST /api/calendar/scan`, 90 s client timeout) shows an in-progress note with elapsed seconds, and afterwards why AI was not used when that happened (`aiReason`, e.g. the account's daily AI budget). Suggested workshops come first and show the time in local time, a Meet/Zoom badge, attendees, Claude's confidence and reason. **Create workshop** imports the event and switches to the new workshop (Live tab). It sends a `proposal` with the title, the length and no parts (`sections: []`). Created events can be switched to. Not-workshop, ignored and not-yet-analysed events sit in a collapsed "Other events" group, with "Create workshop anyway".
- **Materials** (its own tab). A **Workshop** card on top edits the title and the length (`patchWorkshop` with `expectedRevision`; a 409 offers **Load the latest**). Below it, **Sources** shows the context status, the sources (kind, title, link, manual or from the calendar, failed/skipped with reason), Add link, Add note, Remove, Rebuild, and Claude's brief (collapsible). It refetches `GET /api/workshops/:wid/context` whenever `snapshot.context` changes. The status detail has a quiet "Materials" item ("2 sources", "None", "Reading…"). It is informational and is not part of the connection test in setup. Between the Workshop card and Reminders, **Agenda** (`screens/Agenda.tsx`) is an ordered list of short items (32 characters at most, so they fit the glasses): move up, move down, remove, **Add item**, and **Write from my materials** (`POST /api/workshops/:wid/agenda/generate`, 90 s client timeout; asks in a bottom sheet before replacing existing items and shows the server's message when it refuses). Edits stay local until **Save agenda** (`patchWorkshop` with `sections` and `expectedRevision`; only titles and order matter) and are never overwritten by a refresh. A calendar suggestion lists its prepared agenda read-only under a collapsed **Agenda (N)**.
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

`node scripts/ui-shots.mjs <token> <workshopId> <outDir> [serverUrl] [light|dark] [phoneWidths]` (run from the repo root) saves a desktop and a phone screenshot of every tab from a running server; `<token>` is any app token of the account and `phoneWidths` is a comma list such as `360,390,430`.

The server's CORS default is `*` and auth uses bearer tokens (no cookies), so the Vite dev origin can call a server on another port.

### Launch URL parameters (automation / sideload)

- `?server=<url>` pre-fills the server URL, but only if this device is not signed in yet.
- `?server=<url>&pair=<CODE>` redeems an "Add another device" code automatically (`POST /api/pair` with `kind: 'plugin'`, label "Phone (Even app)"), saves the token and opens the live view. The returned workshop may be `null` (the account has none yet); the app then shows "No workshop yet". If a still-valid token is already stored for that server (checked with `GET /api/me`), `pair` is ignored; if the stored token is rejected (revoked / database reset) the code is redeemed. This resolves before the live connection starts.

Both parameters are removed from the address bar with `history.replaceState`.

## The browser preview is labelled

Without the Even app bridge (a normal desktop browser), the Live screen shows a 576×288 green-on-black box captioned **"Browser preview, not real glasses"**. The caption is always visible. The box shows exactly the header, body, footer and menu text that `buildGlassesPage` (`@stagehand/shared`) produces. Under "Try the controls", buttons emulate Scroll up, Scroll down, Tap and Double-tap. Keyboard works too: arrows, Enter, and Backspace/Escape for double-tap. The preview runs the same `GlassesController` state machine as the real renderer.

The preview reports `renderMode: 'preview'` and never claims `sdk`. Only a phone that reported `renderMode: 'sdk'` with `lastRenderOk: true` turns the status line and connection test to "Glasses rendering confirmed" (and lets the status line say "glasses on").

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
| 2 | `body` | text | 0,36,576,64 | alert body or question text, two lines at most; empty on the home page |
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
  App.tsx                  shell: header, tabs, Settings behind the gear, status card, banners, Live screen
  styles.css               design tokens (light only), type scale, every component style
  config.ts                persisted config + URL normalisation
  launchParams.ts          ?server=&pair= handling
  status.ts                Chat capture · Backend · AI · Phone · Glasses status derivation, one-line summary
  api/client.ts            fetch wrapper (base URL, bearer, timeouts, typed ApiRequestError, zod-checked)
  api/live.ts              WebSocket: hello/ready/snapshot/pong/error, ping+ClockSync, backoff, stale detection
  store/hub.ts             app core: config, snapshot state, refresh, act() with idempotent retries,
                           following the active workshop, picking one, /api/me, sign out
  store/context.tsx        React bindings (useSyncExternalStore), 1 s server-clock ticker
  glasses/layout.ts        page → container spec + SDK limit validation
  glasses/input.ts         EvenHubEvent → gesture (click/double/up/down/foreground/exit)
  glasses/sdkRenderer.ts   create / rebuild / textContainerUpgrade, serial queue
  glasses/controller.ts    view state machine, auto-focus, action mapping, status reporting
  glasses/runtime.ts       detectBridge, SDK wiring (events, device, storage), preview sink
  components/StatusBar.tsx StatusLine (summary, chips, detail disclosure) and the connection banner
  components/Timer.tsx     the workshop clock, session controls with the More menu
  components/Alerts.tsx    alert cards incl. AnswerPanel (draft → approve / skip / retry)
  screens/                 Onboarding (setup steps incl. SignInStep), Questions, Materials (Workshop card + sources), Calendar,
                           Settings (autosave; Devices from Pairing.tsx and Data from Data.tsx)
scripts/pack.mjs           .ehpk packaging
scripts/smoke-e2e.ts       end-to-end smoke against a running server (fake recording bridge)
test/                      vitest + Testing Library (fake bridge, fake WebSocket, mocked fetch)
```

## Verification status (honest)

- Unit and UI tests pass (`npx vitest run --project hub`, 118 tests). Calendar connect/scan/import, materials, answer approve/edit/skip/request and glasses approve/skip are tested against mocked fetch and the fake bridge only.
- They cover the renderer against a recording fake bridge, input quirks, focus rules, action mapping and idempotent retries, the Google sign-in flow with fake timers (pending → approved, denied, expired, 410, 401, 429, Cancel, a late answer after Cancel), setup-code and device-code sign-in, the skipped server step (served by the server, and built-in address), sign-ins stored by older versions, following and picking workshops, the Devices section, the calendar reach hint, controls and the More menu, escaping, the alert Details disclosure and fallback tag, questions, the status summary, settings autosave, 401/409 handling and offline versus quiet.
- **Sign-in was not run against real Google.** The Google flow is tested against mocked fetch only. Against the real `apps/server` with a dummy Google client, the sign-in screen, `/api/auth/methods`, `google/start` and the waiting state were checked by eye; the consent, the callback and the approved poll were not. Whether `window.open` leaves the Even app's WebView for the system browser is **not verified**; the visible link and **Copy link** are there for that case.
- The screens were checked by eye in headless Edge at 1366 px, 390 px and 360 px against throwaway local servers with scripted chat: sign-in (Google and codes), every setup step, Settings → Devices, and the Calendar hint on a server with a LAN address. The workshop step after a Google sign-in (calendar suggestions first) was viewed with two canned calendar answers, because the throwaway servers have no real Google connection.
- `scripts/smoke-e2e.ts` passed against the real `apps/server` (AI disabled, so deterministic rules only). Covered: setup-code sign-in, `/api/me`, a second device signed in by code, the live socket following the active workshop, `client_status` recorded by the server, test chat sent through the extension ingestion API that raised an audio alert, a tap that acknowledged it, and a double-tap that called `shutDownPageContainer(1)`.
- **Simulator** (evenhub-simulator 0.9.5, Windows), auto-paired via `?server=&pair=`. The real SDK path rendered the home page, a Start tap, the live countdown, an audio alert from test chat, and scroll + tap → Dismiss → "Done: Dismissed". Screenshots came from `/api/screenshot/glasses`.
- **Not verified on physical G2 glasses or the Even app on a phone.** The simulator can differ from hardware. Font metrics, list row height and the exit-dialog behaviour should be checked on a device.

Simulator screenshots (evenhub-simulator 0.9.5, real SDK path) are in `docs/simulator/`.
