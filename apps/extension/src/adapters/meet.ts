import { normalizeWhitespace } from '@stagehand/shared';
import { anyMatch, clip, findPanel, findText, hasTextContent, queryFirst, visibleText } from './dom.js';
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
      return { state: 'no_chat_panel', detail: 'Open the "In-call messages" (chat) panel and keep it open', messages: [] };
    }
    const list = queryFirst(panel, MEET.messageList);
    if (!list) {
      return { state: 'unsupported_layout', detail: 'Chat panel found but its message list was not recognised', messages: [] };
    }
    const parsed = parseGroupsA(list) ?? parseMessagesB(list);
    if (!parsed) {
      if (hasTextContent(list)) {
        return { state: 'unsupported_layout', detail: 'Chat list has content but no message structure was recognised', messages: [] };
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

function findMeetPanel(doc: Document): Element | null {
  return findPanel(doc, MEET.chatPanel, MEET.chatPanelHeadingSelectors, MEET.chatPanelHeadingText, MEET.chatPanelHeadingContainer);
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
    let group: Element = m;
    while (group.parentElement && group.parentElement !== list) group = group.parentElement;
    if (group !== m) {
      const header = Array.from(group.children).find((c) => !c.matches(MEET.messageB) && !c.querySelector(MEET.messageB));
      if (header) {
        const leaves = textLeaves(header);
        if (leaves[0]) {
          lastName = leaves[0];
          lastTime = leaves[1] ?? null;
        }
      }
    }
    messages.push(buildMessage(m.getAttribute(MEET.messageIdAttr), lastName, null, lastTime, messageText(m)));
  }
  return { strategy: 'message ids', messages };
}
