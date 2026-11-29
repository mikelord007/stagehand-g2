/**
 * ALL DOM selectors and text patterns used by the Meet and Zoom adapters live here.
 *
 * ┌──────────────────────────────────────────────────────────────────────────────┐
 * │ UNVERIFIED against live DOM — modelled from public knowledge; update after   │
 * │ inspecting a controlled meeting.                                             │
 * │                                                                              │
 * │ Every selector below is an *assumption*. The synthetic fixtures in           │
 * │ apps/extension/test/fixtures/dom/*.html are written to match these           │
 * │ assumptions, so passing tests prove adapter logic, NOT that the selectors    │
 * │ match production.                                                            │
 * │ See apps/extension/README.md → "Re-verifying selectors" for the procedure.   │
 * └──────────────────────────────────────────────────────────────────────────────┘
 *
 * Design rules:
 * - Prefer ARIA roles/labels and data-* attributes over obfuscated class names
 *   (Meet's classes are minified and rotate frequently).
 * - Every list has several strategies, tried in order; the first that matches wins.
 * - Only English UI strings are modelled. Other UI languages will typically end up
 *   in `no_chat_panel` / `unsupported_layout` (fail closed: nothing is captured).
 */

/* ============================================================== Google Meet */

export const MEET = {
  /** UNVERIFIED. Meet runs at https://meet.google.com/<code>, code like `abc-defg-hij`. */
  host: 'meet.google.com',
  meetingPath: /^\/[a-z]{3,4}-[a-z]{4}-[a-z]{3,4}(?:[/?#]|$)/i,

  /**
   * UNVERIFIED. Presence of a "Leave call" control means we are inside a call
   * (not lobby/landing). Meet labels the red hang-up button "Leave call".
   */
  inCallIndicators: ['button[aria-label*="Leave call" i]', '[role="button"][aria-label*="Leave call" i]'],

  /**
   * UNVERIFIED. "You left the meeting" / "Return to home screen" screen shown after hang-up,
   * or the "meeting has ended"/"removed" screens. Matched on the text of headings/buttons/alerts.
   */
  endedTextSelectors: 'h1, h2, h3, [role="heading"], [role="alert"], button',
  /** Anchored (whole-text) so a participant typing these words in chat can never match. */
  endedTextPatterns: [
    /^you left the meeting\.?$/i,
    /^you've left the meeting\.?$/i,
    /^the meeting has ended\.?$/i,
    /^you've been removed from the meeting\.?$/i,
    /^return to home screen$/i,
  ],

  /**
   * UNVERIFIED. The chat side panel. Meet titles it "In-call messages".
   * Strategy 1: a landmark whose aria-label mentions "In-call messages".
   * Strategy 2: a heading with text "In-call messages" → its closest landmark/dialog container.
   */
  chatPanel: [
    'aside[aria-label*="In-call messages" i]',
    '[role="complementary"][aria-label*="In-call messages" i]',
    '[role="region"][aria-label*="In-call messages" i]',
  ],
  chatPanelHeadingSelectors: '[role="heading"], h1, h2, h3',
  chatPanelHeadingText: /^\s*In-call messages\s*$/i,
  chatPanelHeadingContainer: 'aside, [role="complementary"], [role="dialog"], [role="region"]',
  /**
   * UNVERIFIED fallback. The composer exists only while the chat panel is open; the panel is found by
   * climbing from it. `panelContainer` names ancestors that are certainly the side panel.
   */
  composerAnchors: [
    'textarea[aria-label*="Send a message" i]',
    'textarea[placeholder*="Send a message" i]',
    '[contenteditable="true"][aria-label*="Send a message" i]',
    'textarea[aria-label*="message" i]',
  ],
  panelContainer: '[data-panel-id], aside, [role="complementary"]',
  /** UNVERIFIED. Meet's own button that opens the chat panel (labelled "Chat with everyone"). */
  chatToggle: ['button[aria-label*="Chat with everyone" i]', '[role="button"][aria-label*="Chat with everyone" i]', 'button[aria-label="Chat" i]'],

  /**
   * UNVERIFIED. The scrolling list of messages inside the panel. Meet announces new chat
   * messages through an aria-live region; we also accept role=log / role=list.
   */
  messageList: ['[role="log"]', '[aria-live="polite"]', '[aria-live="assertive"]', '[role="list"]'],

  /**
   * Strategy A (UNVERIFIED; based on attribute names reported by public chat-export
   * extensions for earlier Meet versions): a *group* element per consecutive run of
   * messages from one sender carries `data-sender-name`, optional `data-sender-id`
   * and `data-formatted-timestamp`; each message inside carries `data-message-id`
   * and/or `data-message-text`.
   */
  groupA: '[data-sender-name]',
  groupSenderNameAttr: 'data-sender-name',
  groupSenderIdAttr: 'data-sender-id',
  groupTimeAttr: 'data-formatted-timestamp',
  messageInGroupA: '[data-message-id], [data-message-text]',

  /**
   * Strategy B (UNVERIFIED, structural fallback): message elements with `data-message-id`
   * anywhere inside the list. The *group* is the list's direct child containing the message;
   * its first element child that contains no message is the header, whose first two
   * non-empty leaf texts are (sender, time).
   */
  messageB: '[data-message-id]',
  /** Longest text an empty chat may hold (its notice about who can see messages) before we call the layout unknown. */
  emptyChatTextMax: 400,

  /** Shared message attributes. */
  messageIdAttr: 'data-message-id',
  messageTextAttr: 'data-message-text',

  /** UNVERIFIED. The teacher's own messages are attributed to "You" in Meet's chat list. */
  selfNames: /^(you)$/i,
  /** Seen live (2026-11-29): your own messages have a header holding only the time, e.g. "10:05 PM" or "22:05". */
  timeLabel: /^\d{1,2}[:.]\d{2}(?:\s?[ap]\.?m\.?)?$/i,

  /* ---- posting approved answers (UNVERIFIED — never checked against live Meet) ---- */

  /**
   * UNVERIFIED. The message composer inside the chat panel (searched ONLY inside the panel
   * found above). Assumed: a <textarea> labelled "Send a message" (Meet's placeholder text);
   * contenteditable variants are accepted as a fallback.
   */
  chatInput: [
    'textarea[aria-label*="Send a message" i]',
    'textarea[placeholder*="Send a message" i]',
    '[contenteditable="true"][aria-label*="Send a message" i]',
    'textarea[aria-label*="message" i]',
    'textarea',
  ],
  /**
   * UNVERIFIED. The send button next to the composer (inside the panel). Assumed to carry an
   * aria-label starting with "Send" (e.g. "Send a message" / "Send message").
   * If none is found the adapter dispatches Enter on the input instead.
   */
  sendButton: [
    'button[aria-label="Send a message" i]',
    'button[aria-label="Send message" i]',
    '[role="button"][aria-label="Send a message" i]',
    'button[aria-label^="Send" i]',
  ],
} as const;

/* ========================================================== Zoom Web App */

export const ZOOM = {
  /**
   * UNVERIFIED. The Zoom Web App/web client runs at https://app.zoom.us/wc/<id>/... ,
   * https://pwa.zoom.us/wc/... or vanity subdomains (https://<org>.zoom.us/wc/<id>/join).
   * In the app.zoom.us shell the meeting itself may be inside an iframe (`#webclient`);
   * the content script is injected into all frames and activates only in the frame that
   * actually hosts the meeting UI (the frame that does NOT itself embed the web-client iframe).
   */
  hostPattern: /(^|\.)zoom\.us$/i,
  webClientPath: /^\/wc\//i,
  webClientHostIframe: 'iframe#webclient, iframe[src*="/wc/"]',

  /** UNVERIFIED. In-meeting UI: the meeting footer / leave button. */
  inCallIndicators: [
    '#wc-footer',
    '#foot-bar',
    '.footer__leave-btn',
    '[class*="footer__leave"]',
    'button[aria-label="Leave"]',
    'button[aria-label="End"]',
    'button[aria-label*="Leave meeting" i]',
    'button[aria-label*="End meeting" i]',
    'button[aria-label*="open the chat" i]',
    'button[aria-label*="close the chat" i]',
    'button[aria-label*="mute my microphone" i]',
  ],
  /** UNVERIFIED. Pre-join (name/preview) screen. */
  preJoinIndicators: ['#preview-join-button', 'button.preview-join-button', '#input-for-name'],

  /** UNVERIFIED. "Meeting ended by host" / "You left the meeting" dialogs. */
  endedTextSelectors: 'h1, h2, h3, [role="heading"], [role="dialog"], [role="alertdialog"], [role="alert"], .zm-modal-body-title',
  /** Anchored at the start; the chat panel is always excluded from this search. */
  endedTextPatterns: [
    /^(?:this|the) meeting has been ended by (?:the )?host/i,
    /^(?:this|the) meeting has ended/i,
    /^you (?:have )?left the meeting/i,
    /^the host has removed you/i,
    /^you have been removed/i,
  ],

  /** UNVERIFIED. Chat panel (right-hand side panel or pop-out). */
  chatPanel: [
    '.chat-container',
    '#wc-container-right [class*="chat-container"]',
    '[class*="chat-container__"]:not([class*="chat-list"])',
    '[role="complementary"][aria-label*="chat" i]',
    '[role="dialog"][aria-label*="chat" i]',
    '[role="region"][aria-label*="chat" i]',
  ],
  chatPanelHeadingSelectors: '[role="heading"], h1, h2, h3, .chat-header__title',
  chatPanelHeadingText: /^\s*(?:Meeting\s+)?(?:Group\s+)?Chat\s*$/i,
  chatPanelHeadingContainer: 'aside, [role="complementary"], [role="dialog"], [role="region"]',

  /** UNVERIFIED. The (possibly virtualised) message list. */
  /** UNVERIFIED fallback: the composer, from which the panel is found by climbing. */
  composerAnchors: [
    '[class*="chat-rtf-box"]',
    '.chat-box textarea',
    '.tiptap[contenteditable="true"]',
    '[contenteditable="true"][aria-label*="message" i]',
    '[contenteditable="true"][aria-placeholder*="message" i]',
    'textarea[placeholder*="message" i]',
    'textarea[aria-label*="message" i]',
  ],

  messageList: [
    '#chat-list-content',
    '.chat-container__chat-list',
    '[class*="chat-container__chat-list"]',
    '[class*="chat-list"]',
    '[role="list"][aria-label*="chat" i]',
    '[role="log"]',
    '[role="list"]',
  ],

  /** UNVERIFIED. One chat item. Consecutive items from one sender omit the header. */
  item: ['.chat-item-container', '.new-chat-item__container', '[class*="new-chat-message__container"]', '[class*="chat-message__container"]', '[class*="chat-item__"][class*="container"]'],
  /** Header parts inside an item (absent on grouped follow-up items). */
  sender: '.chat-item__sender, .new-chat-message__sender, [class*="chat-item__sender"], [class*="chat-message__sender"]',
  receiver: '.chat-item__receiver, .new-chat-message__receiver, [class*="chat-item__receiver"], [class*="chat-receiver"], [class*="chat-message__receiver"]',
  time: '.chat-item__chat-info-time-stamp, .new-chat-message__time',
  text: '.chat-message__text-box, .new-chat-message__text-content, [class*="chat-message__text"], [class*="chat-rtf-box__display"]',
  /** UNVERIFIED. Native message id attributes (only used when present). */
  nativeIdAttrs: ['data-msg-id', 'data-message-id'],
  /** UNVERIFIED. Some builds put an id like `chat-msg-<id>` on the item. */
  nativeIdPrefix: 'chat-msg-',

  /**
   * UNVERIFIED. Accessible label on chat items, e.g.
   * "Alice Chen to Everyone, 10:01 AM, has anyone else lost audio".
   * Used as a fallback when class-based parts are missing.
   */
  ariaLabelPattern: /^(.+?) to (.+?),\s*(\d{1,2}:\d{2}(?:\s*[AP]M)?),\s*([\s\S]+)$/i,

  /** Receiver classification (after stripping a leading "to "). */
  everyoneReceiver: /^everyone$/i,
  privateMarkers: /\((?:direct message|privately)\)|\bprivately\b|\bdirect message\b/i,
  /** "Alice to Me" = a private message to the teacher. */
  selfNames: /^(me|you)$/i,

  /* ---- posting approved answers (UNVERIFIED — never checked against live Zoom) ---- */

  /**
   * UNVERIFIED. The chat composer inside the chat panel. Older web-client builds use a
   * <textarea> in `.chat-box`; newer builds are assumed to use a contenteditable rich-text box.
   * Searched ONLY inside the chat panel. The recipient is whatever the composer currently has
   * selected — the teacher must leave it on "Everyone" (not checked by the extension).
   */
  chatInput: [
    '.chat-box textarea',
    'textarea[aria-label*="Type message" i]',
    '.chat-rtf-box__editor[contenteditable="true"]',
    '.chat-box [contenteditable="true"]',
    '[contenteditable="true"][aria-label*="message" i]',
    'textarea[aria-label*="message" i]',
  ],
  /** UNVERIFIED. Send button; many Zoom builds have none (Enter sends) → Enter fallback. */
  sendButton: [
    'button.chat-box__send-btn',
    'button.chat-rtf-box__send',
    'button[aria-label="Send" i]',
    'button[aria-label^="Send" i]',
  ],
} as const;
