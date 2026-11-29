# Stagehand hub (`apps/hub`)

One Vite + React 19 + TypeScript app with three roles that share all client code:

1. **Desktop host dashboard**: served by the Stagehand server at `/` (same origin) from `apps/hub/dist`, or by Vite in development.
2. **Phone UI inside the Even Hub plugin**: the same app, mobile-first (touch targets of at least 44 px). Covers pairing, connection status and controls.
3. **Glasses renderer** (`src/glasses/`): runs in the phone WebView and draws the G2 display through the Even Hub SDK.

The glasses show one thing at a time. The default home page has the workshop countdown, the current section's time left or overtime, and a short teaching cue. When the server picks a new focus alert, the glasses switch to one alert ("Audio issue · 4 people"). The teacher acknowledges, saves or dismisses it with a scroll and a tap.

## Development

```bash
npm install                      # from the repo root
npm run dev -w apps/hub          # Vite on http://0.0.0.0:5173
VITE_SERVER_URL=http://localhost:8787 npm run dev -w apps/hub   # optional: pre-fill the server URL
npm run build -w apps/hub        # tsc --noEmit + vite build → apps/hub/dist (served by the server)
npx vitest run --project hub     # tests (jsdom, pinned jsdom 29 via test/jsdom-environment.ts)
npx tsc --noEmit -p apps/hub && npx eslint apps/hub
```

The server's CORS default is `*` and auth uses bearer tokens (no cookies), so the Vite dev origin can call a server on another port.

### Launch URL parameters (automation / sideload)

- `?server=<url>` pre-fills the server URL, but only if this device is not paired yet.
- `?server=<url>&pair=<PLUGIN-CODE>` redeems a **plugin** pairing code automatically (`POST /api/pair`, label "Even plugin"), saves the token and opens the live view. If a still-valid token is already stored for that server (checked with `GET /api/me`), `pair` is ignored; if the stored token is rejected (revoked / database reset) the code is redeemed. Pairing resolves before the live connection starts.

Both parameters are removed from the address bar with `history.replaceState`.

## The browser preview is labelled

Without the Even app bridge (a normal desktop browser), the Live screen shows a 576×288 green-on-black box captioned **"Browser preview — not the Even SDK / not real glasses rendering"**. It shows exactly the header, body, footer and menu text that `buildGlassesPage` (`@stagehand/shared`) produces. Buttons emulate Scroll up, Scroll down, Tap and Double-tap. Keyboard works too: arrows, Enter, and Backspace/Escape for double-tap. The preview runs the same `GlassesController` state machine as the real renderer.

The preview reports `renderMode: 'preview'` and never claims `sdk`. Only a plugin that reported `renderMode: 'sdk'` with `lastRenderOk: true` turns the status bar and connection test to "Glasses rendering confirmed".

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
  main.tsx                 boot: Hub, launch params, bridge detection → SDK or preview runtime
  App.tsx                  shell: nav, status bar, banners, tabs, Live screen
  config.ts                persisted config + URL normalisation
  launchParams.ts          ?server=&pair= handling
  status.ts                Chat capture · Backend · AI · Plugin · Glasses status derivation
  api/client.ts            fetch wrapper (base URL, bearer, timeouts, typed ApiRequestError, zod-checked)
  api/live.ts              WebSocket: hello/ready/snapshot/pong/error, ping+ClockSync, backoff, stale detection
  store/hub.ts             app core: config, snapshot state, refresh, act() with idempotent retries
  store/context.tsx        React bindings (useSyncExternalStore), 1 s server-clock ticker
  glasses/layout.ts        page → container spec + SDK limit validation
  glasses/input.ts         EvenHubEvent → gesture (click/double/up/down/foreground/exit)
  glasses/sdkRenderer.ts   create / rebuild / textContainerUpgrade, serial queue
  glasses/controller.ts    view state machine, auto-focus, action mapping, status reporting
  glasses/runtime.ts       detectBridge, SDK wiring (events, device, storage), preview sink
  components/, screens/    Onboarding, Live, Questions, Agenda, Settings, Pairing, Data
scripts/pack.mjs           .ehpk packaging
scripts/smoke-e2e.ts       end-to-end smoke against a running server (fake recording bridge)
test/                      vitest + Testing Library (fake bridge, fake WebSocket, mocked fetch)
```

## Verification status (honest)

- Unit and UI tests pass (`npx vitest run --project hub`). They cover the renderer against a recording fake bridge, input quirks, focus rules, action mapping and idempotent retries, onboarding, controls, escaping, questions, 401/409 handling and offline versus quiet.
- `scripts/smoke-e2e.ts` passed against the real `apps/server` (AI disabled, so deterministic rules only). Covered: pairing, the live socket, `client_status` recorded by the server, test chat sent through the extension ingestion API that raised an audio alert, a tap that acknowledged it, and a double-tap that called `shutDownPageContainer(1)`.
- **Simulator** (evenhub-simulator 0.9.5, Windows), auto-paired via `?server=&pair=`. The real SDK path rendered the home page, a Start tap, the live countdown, an audio alert from test chat, and scroll + tap → Dismiss → "Done: Dismissed". Screenshots came from `/api/screenshot/glasses`.
- **Not verified on physical G2 glasses or the Even app on a phone.** The simulator can differ from hardware. Font metrics, list row height and the exit-dialog behaviour should be checked on a device.

Simulator screenshots (evenhub-simulator 0.9.5, real SDK path) are in `docs/simulator/`.
