import { normalizeWhitespace } from '@stagehand/shared';
import { anyMatch, clip, findPanel, findText, queryFirst, visibleText } from './dom.js';
import { postChatWith, type PostSpec } from './post.js';
import { MEET } from './selectors.js';
import { MAX_MESSAGE_NODES, type Adapter, type InspectResult, type ParsedMessage } from './types.js';

/**
 * Google Meet adapter.
 *
 * Meet's in-call chat ("In-call messages") is visible to everyone in the call and, to our
 * knowledge, Meet has no in-call private/direct messages. We therefore mark a message
 * `everyone` ONLY when its node sits inside the recognised chat panel's message list.
 * Anything outside the panel (e.g. new-message toasts shown while the panel is closed)
 * is never parsed.
 */
export const meetAdapter: Adapter = {
  platform: 'meet',

  detect(location) {
    return location.hostname === MEET.host;
  },

  inspect(doc, location): InspectResult {
    const panel = findMeetPanel(doc);
    if (findText(doc, MEET.endedTextSelectors, MEET.endedTextPatterns, panel)) {
      return { state: 'meeting_ended', detail: 'Meet shows the "left the meeting" screen', messages: [] };
    }
    if (!MEET.meetingPath.test(location.pathname)) {
      return { state: 'not_in_meeting', detail: 'Not on a Meet meeting URL', messages: [] };
    }
    if (!anyMatch(doc, MEET.inCallIndicators)) {
      return { state: 'not_in_meeting', detail: 'In the lobby or still joining (no "Leave call" control found)', messages: [] };
    }
    if (!panel) {
      return { state: 'no_chat_panel', detail: clip(`Open the chat panel and keep it open (${describeDom(doc)})`, 200), messages: [] };
    }
    const list = findMessageList(panel);
    if (!list) {
      return { state: 'unsupported_layout', detail: clip(`Chat panel found but no message list (${describeDom(doc)})`, 200), messages: [] };
    }
    const parsed = parseGroupsA(list) ?? parseMessagesB(list);
    if (!parsed) {
      // Seen live (2026-11-29): an empty Meet chat still shows a short notice ("Messages can only be
      // seen by people in the call…"), so text without messages is normal. Only a lot of text, or rows that
      // repeat like messages do, with no recognisable message means Meet's layout changed.
      if (visibleText(list).length > MEET.emptyChatTextMax || hasRepeatedBlocks(list)) {
        return { state: 'unsupported_layout', detail: clip(`Chat has content but no message structure (${describeDom(doc)})`, 200), messages: [] };
      }
      return { state: 'capturing', detail: 'Chat panel open — no messages yet', messages: [] };
    }
    return {
      state: 'capturing',
      detail: `Chat panel open (${parsed.strategy})`,
      messages: parsed.messages.slice(-MAX_MESSAGE_NODES),
    };
  },

  postChat(ctx, text, opts) {
    return postChatWith(MEET_POST, ctx, text, opts);
  },
};

/** Two or more sibling blocks of the same kind that each hold text: that is what a run of messages looks like. */
function hasRepeatedBlocks(list: Element): boolean {
  for (const parent of [list, ...Array.from(list.querySelectorAll('*')).slice(0, 300)]) {
    const seen = new Map<string, number>();
    for (const child of Array.from(parent.children)) {
      if (child.children.length === 0 || !visibleText(child)) continue;
      const key = `${child.tagName}.${child.className}`;
      const n = (seen.get(key) ?? 0) + 1;
      if (n >= 2) return true;
      seen.set(key, n);
    }
  }
  return false;
}

function findMeetPanel(doc: Document): Element | null {
  const byLabel = findPanel(doc, MEET.chatPanel, MEET.chatPanelHeadingSelectors, MEET.chatPanelHeadingText, MEET.chatPanelHeadingContainer);
  if (byLabel && (findMessageList(byLabel) || queryFirst(byLabel, MEET.chatInput.slice(0, 3)))) return byLabel;
  // Fallback: the chat composer ("Send a message…") only exists inside the open chat panel.
  // Climb from it to the smallest ancestor that also holds the message list.
  const composer = queryFirst(doc, MEET.composerAnchors);
  if (!composer) return byLabel;
  let el: Element | null = composer.parentElement;
  let fallback: Element | null = null;
  for (let depth = 0; el && el !== doc.body && depth < 14; depth++, el = el.parentElement) {
    if (el.matches(MEET.panelContainer)) return el;
    if (!fallback && (queryFirst(el, MEET.messageList) || el.querySelector(MEET.messageB))) fallback = el;
  }
  return fallback ?? byLabel;
}

/**
 * The element that holds the messages. Meet has more than one live region in the panel (one only
 * announces), so prefer a candidate that actually contains messages; the panel itself is the last resort.
 */
function findMessageList(panel: Element): Element | null {
  const candidates = MEET.messageList.flatMap((sel) => Array.from(panel.querySelectorAll(sel)));
  const withMessages = candidates.find((c) => c.querySelector(MEET.messageB) || c.querySelector(MEET.groupA));
  if (withMessages) return withMessages;
  if (panel.querySelector(MEET.messageB) || panel.querySelector(MEET.groupA)) return panel;
  return candidates[0] ?? (queryFirst(panel, MEET.chatInput.slice(0, 3)) ? panel : null);
}

/** A few counts for the status line, so a selector mismatch can be diagnosed from the app. No message text. */
function describeDom(doc: Document): string {
  const n = (sel: string) => doc.querySelectorAll(sel).length;
  const headings = Array.from(doc.querySelectorAll('[role="heading"], h1, h2, h3'))
    .map((h) => clip(normalizeWhitespace(h.textContent ?? ''), 24))
    .filter(Boolean)
    .slice(0, 4)
    .join('|');
  return `ta:${n('textarea')} ce:${n('[contenteditable="true"]')} msg:${n(MEET.messageB)} live:${n('[aria-live]')} aside:${n('aside')} panel:${n('[data-panel-id]')} h:${headings}`;
}

const MEET_POST: PostSpec = {
  inspect: (doc, location) => meetAdapter.inspect(doc, location),
  findPanel: findMeetPanel,
  inputSelectors: MEET.chatInput,
  sendSelectors: MEET.sendButton,
};

interface Parsed {
  strategy: string;
  messages: ParsedMessage[];
}

function buildMessage(
  nativeId: string | null,
  name: string,
  senderId: string | null,
  timeLabel: string | null,
  text: string,
): ParsedMessage {
  const authorName = clip(name || 'Unknown', 120);
  return {
    nativeId: nativeId ? clip(nativeId, 200) : null,
    authorName,
    authorId: senderId ? clip(senderId, 200) : null,
    identityQuality: senderId ? 'platform_id' : name ? 'display_name' : 'unknown',
    timeLabel: timeLabel ? clip(timeLabel, 64) : null,
    text,
    scope: 'everyone',
    isSelf: MEET.selfNames.test(name),
  };
}

/** Outermost matches only (a `[data-message-id]` wrapping a `[data-message-text]` counts once). */
function outermost(container: Element, selector: string): Element[] {
  return Array.from(container.querySelectorAll(selector)).filter((el) => {
    const outer = el.parentElement?.closest(selector);
    return !outer || !container.contains(outer);
  });
}

function messageText(el: Element): string {
  const attr = el.getAttribute(MEET.messageTextAttr);
  if (attr && attr.trim()) return normalizeWhitespace(attr);
  const textEl = el.matches(`[${MEET.messageTextAttr}]`) ? el : (el.querySelector(`[${MEET.messageTextAttr}]`) ?? el);
  return visibleText(textEl);
}

/** Strategy A: group elements carrying `data-sender-name` (see selectors.ts). */
function parseGroupsA(list: Element): Parsed | null {
  const groups = outermost(list, MEET.groupA);
  if (groups.length === 0) return null;
  const messages: ParsedMessage[] = [];
  for (const g of groups) {
    const name = normalizeWhitespace(g.getAttribute(MEET.groupSenderNameAttr) ?? '');
    const senderId = g.getAttribute(MEET.groupSenderIdAttr);
    const time = normalizeWhitespace(g.getAttribute(MEET.groupTimeAttr) ?? '') || null;
    for (const m of outermost(g, MEET.messageInGroupA)) {
      const nativeId = m.getAttribute(MEET.messageIdAttr) ?? m.querySelector(`[${MEET.messageIdAttr}]`)?.getAttribute(MEET.messageIdAttr) ?? null;
      messages.push(buildMessage(nativeId, name, senderId, time, messageText(m)));
    }
  }
  return { strategy: 'group attributes', messages };
}

/** Leaf elements (no element children) with non-empty text, in document order. */
function textLeaves(el: Element): string[] {
  const out: string[] = [];
  for (const e of Array.from(el.querySelectorAll('*'))) {
    if (e.children.length === 0 && !e.closest('button, [role="button"], [aria-hidden="true"]')) {
      const t = normalizeWhitespace(e.textContent ?? '');
      if (t) out.push(t);
    }
  }
  return out;
}

/** Strategy B: `[data-message-id]` elements with structural group headers. */
function parseMessagesB(list: Element): Parsed | null {
  const nodes = outermost(list, MEET.messageB);
  if (nodes.length === 0) return null;
  const messages: ParsedMessage[] = [];
  let lastName = '';
  let lastTime: string | null = null;
  for (const m of nodes) {
    // The sender header sits beside the messages of one group, at whatever depth Meet nests them:
    // walk up from the message and take the nearest earlier sibling that holds text but no message.
    let child: Element = m;
    let found = false;
    while (!found && child.parentElement && child !== list) {
      const parent: Element = child.parentElement;
      let sib = child.previousElementSibling;
      while (sib && !found) {
        if (sib.matches(MEET.messageB) || sib.querySelector(MEET.messageB)) break; // an earlier message: same sender run
        const leaves = textLeaves(sib);
        if (leaves[0]) {
          // Meet shows no name above your own messages, only the time: a header that is just a time is you.
          const onlyTime = MEET.timeLabel.test(leaves[0]);
          lastName = onlyTime ? 'You' : leaves[0];
          lastTime = onlyTime ? leaves[0] : (leaves[1] ?? null);
          found = true;
        }
        sib = sib.previousElementSibling;
      }
      if (sib && !found) break;
      if (parent === list) break;
      child = parent;
    }
    messages.push(buildMessage(m.getAttribute(MEET.messageIdAttr), lastName, null, lastTime, messageText(m)));
  }
  return { strategy: 'message ids', messages };
}
