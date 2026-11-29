# Stagehand capture — Chromium extension (Manifest V3)

Forwards the **everyone-visible** in-meeting chat of **Google Meet** or the **Zoom Web App** (browser) to
your Stagehand server while you explicitly press **Start capture**. The server turns it into alerts for the
teacher's Even Realities G2 glasses. When the teacher approves a drafted answer (on the glasses/phone), the
extension types it into the **same meeting chat** it is capturing (see “Posting approved answers”).

> **Verification status: adapters tested only against synthetic DOM fixtures; not verified on live Meet/Zoom.**
> Every selector is an assumption modelled from public knowledge (see `src/adapters/selectors.ts`). This includes
> the chat input and send-button selectors used to post answers — they have **never** been checked against live
> Meet or Zoom.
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
4. The popup shows “Paired to <server host>”. **Unpair** stops capture, deletes the token, the pending queue and
   the dedupe history, and gives the host permission back.

**Pair once.** The pairing belongs to the teacher's *account*, not to one workshop: the server sends captured chat
to the owner's **active workshop** (the most recently started live run; otherwise the workshop last created,
imported or selected in the dashboard). Running a different workshop needs no re-pairing. The extension stores
only server URL + token; the workshop chat currently goes to is stored separately, taken from the pair response
and refreshed by every heartbeat. While capturing, the popup shows “Sending chat to: <workshop title>”, or “No
workshop yet — create one in the dashboard”. Without a workshop or live run the server answers `409
no_active_session`; messages stay buffered and are sent once one exists.

Pairing again with a code that yields a different client record (or a different server) stops any capture and
clears the pending queue (queue entries carry the pairing's client id and are dropped if they don't match). A
`401/403` from the server marks the pairing invalid and stops capture — pair again with a new code. State saved by
older versions (pairing tied to one workshop) keeps working after an update, without pairing again.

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

## Posting approved answers into the chat

The server drafts answers to repeated questions; the teacher approves one; the server queues it in an *outbox*.
While a capture is active the extension posts queued answers into the chat of the **captured tab only**:

1. The service worker long-polls `GET {server}/api/ingest/outbox?waitMs=25000` (bearer token). Items it receives
   are leased to it for 60 s. A heartbeat answering `outboxPending > 0` also triggers an immediate fetch (fallback
   if the worker was suspended mid-poll); the 30 s alarm restarts the loop too. Errors back off with the same
   exponential backoff as delivery; `401/403` invalidates the pairing. Stop / unpair aborts the poll.
2. For each item the worker sends `post_chat {id, text}` to **one frame of the captured tab** (the frame whose
   health report shows the chat) — never to any other tab — and waits up to 10 s for the reply. The pairing token
   is never sent to the page.
3. The content script (`src/adapters/post.ts`, via each adapter's `postChat`):
   - collapses the text to **one line of plain text** (newlines/control characters → spaces), max **500** chars
     (`text_too_long`);
   - finds the composer **inside the open chat panel** — it never opens panels: if the panel is closed or the
     composer is not recognised → `no_chat_input`; if the composer already contains text (the teacher is typing)
     → `chat_input_busy` (the draft is not overwritten);
   - inserts the text the way React-style apps register it: native `value` setter + `input` event for a
     `<textarea>`, `document.execCommand('insertText')` (fallback: text + `input` event) for contenteditable;
   - clicks the send button (waiting ≤ 1.5 s for it to become enabled), or dispatches **Enter** if there is no
     usable button (`send_button_missing` if Enter left the text in the box);
   - confirms that **one more own message** (“You” on Meet, “Me” on Zoom) with exactly that text is in the chat
     list within 5 s — otherwise `not_confirmed`.
4. The worker POSTs `{ ok, error, detail }` to `/api/ingest/outbox/:id/result`. Other error codes:
   `not_capturing` (no capture, or the meeting page has not reported / its script is gone), `timeout` (no reply in
   10 s), `invalid_reply`, `invalid_item`, `empty_text`, `input_rejected`, `post_error`.

**Never posted twice.** The last 200 outbox ids are remembered in `chrome.storage.local`. The record is written
*before* the page is touched, so if the result report is lost (or the worker dies) and the item is leased again:
confirmed posts are reported `ok: true` without typing again; posts that may have gone out (unconfirmed, timeout,
interrupted) are reported as failed and are not retyped. Failures where nothing was sent (e.g. panel closed) are
not recorded, so the item can still be posted on a later lease once the panel is open.

**Never re-ingested.** A posted answer appears as the teacher's own message, which capture already skips. As a
second guard the content script remembers each text it posts for 2 min and does not forward the first chat message
with exactly that text, even if the platform does not label it as own.

On Zoom the message goes to whichever recipient the composer has selected — keep it on **Everyone**.

## Capture health (popup)

Platform, state (`capturing`, `no_chat_panel`, `unsupported_layout`, `not_in_meeting`, `meeting_ended`,
`stopped`), last message seen, messages sent (+ server duplicates), buffered (queue size / 500), dropped
(queue overflow, oversize, entries from an earlier pairing), skipped private / ambiguous / own, last delivery result,
server session (`active` / “no active session — buffering”), the workshop chat is going to, backend reachability, and — once anything was posted —
a quiet line “Answers posted: N · failed: M (last error: code)”. The same health is sent to
the server via `POST /api/ingest/heartbeat` (at most every ~15 s while capturing) so the dashboard shows it.

## Privacy

- Chat text, display names and visible time labels are sent only to the Stagehand server **you** paired with,
  over the permission you granted for that origin. **The server may process the text with the AI provider
  configured by its owner** (disclosed in the popup).
- The token lives in `chrome.storage.local` and is never sent to content scripts or pages. Content scripts
  receive only a random `captureId` and the text of approved answers to post.
- Runtime messages are accepted only from this extension (`sender.id === chrome.runtime.id`); popup commands
  only from extension pages; content messages only from the active capture's tab with the matching `captureId`. `post_chat` is sent only to the
  active capture's tab; the content script accepts it only from this extension's worker with the matching `captureId`.
  All payloads are validated with zod.
- Permissions: `storage`, `scripting`, `alarms`; host permissions only for `https://meet.google.com/*`,
  `https://app.zoom.us/*`, `https://*.zoom.us/*`; the Stagehand server origin is an optional host permission
  requested at pairing time. Posting answers needs no extra permission.

## Architecture

```
src/
  adapters/selectors.ts   ALL selectors + text patterns (UNVERIFIED — see header comment)
  adapters/meet.ts        Google Meet adapter: detect() / inspect() → { state, detail, messages }
  adapters/zoom.ts        Zoom Web App adapter (receiver → everyone/private/ambiguous)
  adapters/dom.ts         layout-free text helpers
  adapters/post.ts        postChat: find composer, insert text, send (button/Enter), confirm own message
  content/engine.ts       generic engine: MutationObserver (throttled 250 ms) + 5 s rescan + 10 s health,
                          computeSourceKeys dedupe, history baseline, skip self/private/ambiguous
  content/bootstrap.ts    idempotent activation, stop + post_chat listener (posts serialised), pagehide cleanup
  background/controller.ts  worker logic (chrome-free, unit-tested): pairing (account-level), capture lifecycle, queue,
                          delivery (batches ≤ 100, backoff+jitter, 401/403/409/413 handling), heartbeat,
                          outbox loop (long-poll, post to the captured tab, result report, idempotency)
  background/outbox.ts    outbox constants, bounded posted-id history, target-frame choice
  background/queue.ts     bounded persisted queue (500, drop-oldest), dedupe against sent keys
  background/backoff.ts   exponential backoff with jitter (1 s … 60 s; 409 capped at 30 s)
  background/validate.ts  runtime-message sender + payload validation
  background/index.ts     chrome wiring (listeners registered synchronously; 30 s alarm)
  popup/                  popup UI (plain TS, textContent only)
  protocol.ts / messages.ts  message shapes (zod-free subset for the content bundle)
```

The service worker keeps **no** state in globals: pairing, current workshop, active capture, stats, queue, sent-key history,
delivery/backoff state, backend status, outbox backoff/counters and posted outbox ids are all in
`chrome.storage.local` (only the running outbox long-poll lives in memory; the alarm/heartbeat restart it), so termination at any point is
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
   - **posting** (`chatInput`, `sendButton`): with the chat panel open, inspect the message box and the send
     button. Check that the composer is *inside* the element `chatPanel` matches (posting only searches there),
     whether it is a `<textarea>` or a contenteditable element, its `aria-label`/placeholder, and the send
     button's `aria-label`/class and whether it is `disabled` until text is typed. Quick console checks, e.g.
     `document.querySelector('aside textarea')`, `document.querySelector('button[aria-label^="Send" i]')`.
   In the console you can test quickly, e.g. `document.querySelectorAll('[data-message-id]').length`.
5. Update `selectors.ts` (and only it, ideally). Keep the “UNVERIFIED” marker on anything you did not confirm
   and note the date + platform version next to what you did confirm.
6. Save a **sanitised** copy of the relevant DOM (replace names/text with invented ones, strip unrelated markup)
   as a new fixture in `test/fixtures/dom/` and add a test case in `test/meet.test.ts` / `test/zoom.test.ts`.
7. `npm run build -w apps/extension`, reload the extension in `chrome://extensions`, Start capture and confirm
   in the popup: state `capturing`, messages sent increasing, private/ambiguous counters for the DM test,
   own message not sent; confirm on the Stagehand dashboard that only everyone-visible messages arrived.
8. Posting: approve a drafted answer in Stagehand while capture runs, with the chat panel open and (Zoom) the
   recipient on **Everyone**. Confirm it appears **once** in the meeting chat as your own message, that the
   participant sees it, that the popup shows “Answers posted: 1”, that it was *not* ingested (dashboard; “Skipped
   (your own)” increases) and that the server recorded `ok: true`. Repeat with the chat panel closed (expect
   `no_chat_input`, nothing typed) and with a half-typed draft in the box (expect `chat_input_busy`, draft
   untouched). If the message appeared but the result is `not_confirmed`, check the own-name labels
   (`selfNames`) and message-text parsing; if nothing was typed, check `chatInput`; if the text stays in the
   box, check `sendButton` (or whether Enter sends on that build).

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
- Posted answers are flattened to one line (no paragraphs/formatting). On Zoom the composer's selected recipient
  is not checked. Confirmation relies on the platform labelling own messages “You”/“Me”; if it does not, answers
  may be posted but reported `not_confirmed` (and then never retyped).
- Without native message ids, keys are fingerprints (author + time label + text + occurrence index). If the
  platform unmounts older messages, occurrence indices of *exact* duplicates within the same minute can shift
  (documented in `@stagehand/shared` `computeSourceKeys`).
- Leaving a meeting is detected from explicit “ended/left” screens or, after an 8 s grace period, from the
  meeting UI disappearing.
- If the chat panel is opened after Start, the messages visible at that moment are treated as history (not sent)
  unless “include messages already visible” was ticked.
- Content→worker delivery failures are retried from an in-page buffer (max 500); if the page itself is closed
  before the worker receives them, those messages are lost.
