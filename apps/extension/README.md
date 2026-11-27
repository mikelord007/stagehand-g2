# Stagehand capture — Chromium extension (Manifest V3)

Forwards the **everyone-visible** in-meeting chat of **Google Meet** or the **Zoom Web App** (browser) to
your Stagehand server while you explicitly press **Start capture**. The server turns it into alerts for the
teacher's Even Realities G2 glasses.

> **Verification status: adapters tested only against synthetic DOM fixtures; not verified on live Meet/Zoom.**
> Every selector is an assumption modelled from public knowledge (see `src/adapters/selectors.ts`).
> Expect to re-verify selectors (procedure below) before relying on this in a real workshop.

## Install (unpacked)

```bash
npm install                      # from the repo root
npm run build -w apps/extension  # → apps/extension/build/
npm run package -w apps/extension  # → artifacts/stagehand-extension-0.1.0.zip (optional)
```

1. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
2. Enable **Developer mode**.
3. **Load unpacked** → select `apps/extension/build`.
4. Pin “Stagehand capture” to the toolbar.

(Branded Google Chrome ignores the `--load-extension` command-line switch, so loading must be done through
the UI as above.)

## Pairing

1. In the Stagehand dashboard, create a pairing code of kind **extension** (valid 10 minutes, single use).
2. Open the extension popup, enter the **server URL** (e.g. `https://stagehand.example.com`; `http://` is only
   accepted for `localhost` / `127.0.0.1`) and the **code**, press **Pair**.
3. Chrome asks for permission to access **that server only** (`chrome.permissions.request` for
   `<scheme>://<host>/*`; no port in the pattern, so any port on that host). The extension then calls
   `POST {server}/api/pair` with `kind: "extension"` and stores the returned token in `chrome.storage.local`.
4. The popup shows the paired workshop title. **Unpair** stops capture, deletes the token, the pending queue and
   the dedupe history, and gives the host permission back.

Pairing to a *different* workshop stops any capture and clears the pending queue (queue entries carry their
workshop id and are dropped if they don't match the current pairing). A `401/403` from the server marks the
pairing invalid and stops capture — pair again with a new code.

## Start / Stop

1. Join the meeting **in a browser tab** (Meet: `meet.google.com/xxx-xxxx-xxx`; Zoom: “Join from your browser”,
   `app.zoom.us/wc/...` or `<org>.zoom.us/wc/...`).
2. **Open the chat panel and keep it open.**
3. In the popup choose the meeting tab, press **Start capture**.
   - By default capture starts from **now**: messages already visible when capture first sees the chat list
     are marked as seen and *not* sent. Tick **“Include messages already visible”** to send them too.
4. **Stop capture** at any time. Capture also stops automatically when the tab is closed, navigates away from
   the meeting origin, the meeting ends / you leave, you start capture on another tab (only one capture at a
   time), or you unpair.

The content script is **never** declared in the manifest: it is injected with `chrome.scripting.executeScript`
(all frames of the chosen tab) only when you press Start, and re-injected after the tab reloads during an active
capture. Injection is idempotent (a window symbol guards against double activation); frames where no adapter
recognises a meeting exit quietly.

## What is / isn't captured

| Captured | Not captured |
| --- | --- |
| Messages visible to you in the chat panel of the chosen tab, from Start onward | Anything while the chat panel is closed (state `no_chat_panel`) |
| Meet in-call messages (visible to everyone in the call) | History before capture started, messages the platform already unmounted (virtualised lists) |
| Zoom messages whose recipient is clearly **Everyone** | Zoom private/direct messages (“Direct Message”, “Privately”, “to Me”) — skipped and counted |
| | Zoom messages to “Hosts and panelists”, to a bare name, or with unknown recipient — *ambiguous*, skipped and counted |
| | Your own messages (“You” on Meet, “Me” on Zoom) |
| | Meet new-message toasts/previews outside the chat panel |
| | The native Zoom desktop app (a browser extension cannot see it) — use the Zoom Web App |
| | Unrecognised layouts (state `unsupported_layout`) — nothing is guessed |

Identity: Meet/Zoom expose display names only (unless a participant id attribute is found), so authors are
`identityQuality: "display_name"` — two people with the same name count as one; renames count as two.

## Capture health (popup)

Platform, state (`capturing`, `no_chat_panel`, `unsupported_layout`, `not_in_meeting`, `meeting_ended`,
`stopped`), last message seen, messages sent (+ server duplicates), buffered (queue size / 500), dropped
(queue overflow, oversize, other-workshop entries), skipped private / ambiguous / own, last delivery result,
server session (`active` / “no active session — buffering”), backend reachability. The same health is sent to
the server via `POST /api/ingest/heartbeat` (at most every ~15 s while capturing) so the dashboard shows it.

## Privacy

- Chat text, display names and visible time labels are sent only to the Stagehand server **you** paired with,
  over the permission you granted for that origin. **The server may process the text with the AI provider
  configured by its owner** (disclosed in the popup).
- The token lives in `chrome.storage.local` and is never sent to content scripts or pages. Content scripts
  receive only a random `captureId`.
- Runtime messages are accepted only from this extension (`sender.id === chrome.runtime.id`); popup commands
  only from extension pages; content messages only from the active capture's tab with the matching `captureId`.
  All payloads are validated with zod.
- Permissions: `storage`, `scripting`, `alarms`; host permissions only for `https://meet.google.com/*`,
  `https://app.zoom.us/*`, `https://*.zoom.us/*`; the Stagehand server origin is an optional host permission
  requested at pairing time.

## Architecture

```
src/
  adapters/selectors.ts   ALL selectors + text patterns (UNVERIFIED — see header comment)
  adapters/meet.ts        Google Meet adapter: detect() / inspect() → { state, detail, messages }
  adapters/zoom.ts        Zoom Web App adapter (receiver → everyone/private/ambiguous)
  adapters/dom.ts         layout-free text helpers
  content/engine.ts       generic engine: MutationObserver (throttled 250 ms) + 5 s rescan + 10 s health,
                          computeSourceKeys dedupe, history baseline, skip self/private/ambiguous
  content/bootstrap.ts    idempotent activation, stop listener, pagehide cleanup
  background/controller.ts  worker logic (chrome-free, unit-tested): pairing, capture lifecycle, queue,
                          delivery (batches ≤ 100, backoff+jitter, 401/403/409/413 handling), heartbeat
  background/queue.ts     bounded persisted queue (500, drop-oldest), dedupe against sent keys
  background/backoff.ts   exponential backoff with jitter (1 s … 60 s; 409 capped at 30 s)
  background/validate.ts  runtime-message sender + payload validation
  background/index.ts     chrome wiring (listeners registered synchronously; 30 s alarm)
  popup/                  popup UI (plain TS, textContent only)
  protocol.ts / messages.ts  message shapes (zod-free subset for the content bundle)
```

The service worker keeps **no** state in globals: pairing, active capture, stats, queue, sent-key history,
delivery/backoff state and backend status are all in `chrome.storage.local`, so termination at any point is
harmless (the alarm resumes delivery; the server dedupes on `(sessionId, sourceKey)` too). `observedAt` is the
extension clock at first observation and `sentAt` the clock at send time, matching the server's
`mapClientTime`.

## Re-verifying selectors against a live controlled meeting

Do this with **your own test meeting** and test accounts only.

1. Start a meeting you control (Meet: a new meeting from your account; Zoom: your own meeting, joined via
   “Join from your browser”). Join from a second browser profile/device as a fake participant.
2. In the teacher tab open the chat panel. From the participant, send: a normal message, the same text twice in
   a row, a multi-line message; on Zoom also a direct message to the teacher and (if available) a message to
   “Hosts and panelists”. From the teacher send one message.
3. Open DevTools (F12) in the teacher tab → **Elements**. For Zoom, select the frame that contains the meeting UI
   in the console's context dropdown (the web client may be inside an `iframe#webclient`).
4. Check each entry in `src/adapters/selectors.ts`, in order:
   - meeting/in-call indicators (`inCallIndicators`, Meet “Leave call” button, Zoom footer),
   - chat panel (`chatPanel`, or the heading text), message list (`messageList`),
   - per-message structure (Meet: `data-sender-name` / `data-message-id` / header layout; Zoom: item, sender,
     receiver, time, text classes, `aria-label` format), native id attributes,
   - the “ended” screens (leave the meeting / end it, then inspect).
   In the console you can test quickly, e.g. `document.querySelectorAll('[data-message-id]').length`.
5. Update `selectors.ts` (and only it, ideally). Keep the “UNVERIFIED” marker on anything you did not confirm
   and note the date + platform version next to what you did confirm.
6. Save a **sanitised** copy of the relevant DOM (replace names/text with invented ones, strip unrelated markup)
   as a new fixture in `packages/fixtures/dom/` and add a test case in `test/meet.test.ts` / `test/zoom.test.ts`.
7. `npm run build -w apps/extension`, reload the extension in `chrome://extensions`, Start capture and confirm
   in the popup: state `capturing`, messages sent increasing, private/ambiguous counters for the DM test,
   own message not sent; confirm on the Stagehand dashboard that only everyone-visible messages arrived.

## Development

```bash
npx tsc -p apps/extension               # typecheck
npx eslint apps/extension               # lint
npx vitest run --project extension      # tests (jsdom + node)
npm run build -w apps/extension         # unpacked build
npm run package -w apps/extension       # zip into artifacts/
```

Tests use a small custom jsdom environment (`test/jsdom-environment.ts`) that loads this package's pinned
`jsdom@~29.1` — newer jsdom majors hoisted to the repo root require Node ≥ 22.22 and crash on Node 22.14.

## Known limitations

- Selectors are unverified against live platforms (see above); UI-language other than English is not modelled.
- Without native message ids, keys are fingerprints (author + time label + text + occurrence index). If the
  platform unmounts older messages, occurrence indices of *exact* duplicates within the same minute can shift
  (documented in `@stagehand/shared` `computeSourceKeys`).
- Leaving a meeting is detected from explicit “ended/left” screens or, after an 8 s grace period, from the
  meeting UI disappearing.
- If the chat panel is opened after Start, the messages visible at that moment are treated as history (not sent)
  unless “include messages already visible” was ticked.
- Content→worker delivery failures are retried from an in-page buffer (max 500); if the page itself is closed
  before the worker receives them, those messages are lost.
