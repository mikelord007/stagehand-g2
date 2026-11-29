# DOM fixtures (synthetic, sanitized)

These HTML files are **hand-authored models** of the Google Meet and Zoom Web App chat panels, written
from the selector assumptions documented in `apps/extension/src/adapters/selectors.ts`. They are *not*
captures of live meeting DOM (no controlled live meeting was available while building). They exist to
test adapter behaviour (grouping, rerenders, private-message exclusion, unsupported layouts).
Passing tests against them is **not** live-platform verification. See `TEST_RESULTS.md`.

Composer markup (`meet-chat-basic.html`, `zoom-chat-basic.html`, `zoom-chat-rtf.html`) models the equally unverified
`chatInput` / `sendButton` selectors. The fixtures are static: `test/post-chat.test.ts` simulates what the platform
would do on send (append an own "You"/"Me" message, clear the box).
