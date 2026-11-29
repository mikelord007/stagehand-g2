import { normalizeWhitespace, type MessageScope } from '@stagehand/shared';
import { anyMatch, clip, findPanel, findText, hasTextContent, queryFirst, visibleText } from './dom.js';
import { postChatWith, type PostSpec } from './post.js';
import { ZOOM } from './selectors.js';
import { MAX_MESSAGE_NODES, type Adapter, type InspectResult, type ParsedMessage } from './types.js';

/**
 * Zoom Web App adapter (browser web client only — the native Zoom desktop app's chat is
 * not reachable from a browser extension).
 *
 * Scope rules (fail closed):
 * - receiver "Everyone"                                → `everyone`
 * - "(Direct Message)", "(Privately)", "Privately", receiver "Me"/"You" → `private`
 * - anything else ("Hosts and panelists", a bare name, missing)         → `ambiguous`
 * Consecutive items without a header inherit sender, receiver and time from the previous item.
 */
export const zoomAdapter: Adapter = {
  platform: 'zoom',

  detect(location, doc) {
    if (!ZOOM.hostPattern.test(location.hostname)) return false;
    if (!ZOOM.webClientPath.test(location.pathname)) return false;
    // The app.zoom.us shell may embed the meeting in an iframe; let that inner frame do the work.
    return doc.querySelector(ZOOM.webClientHostIframe) === null;
  },

  inspect(doc, location): InspectResult {
    const panel = findZoomPanel(doc);
    if (findText(doc, ZOOM.endedTextSelectors, ZOOM.endedTextPatterns, panel)) {
      return { state: 'meeting_ended', detail: 'Zoom shows a "meeting ended / left" notice', messages: [] };
    }
    if (!ZOOM.webClientPath.test(location.pathname)) {
      return { state: 'not_in_meeting', detail: 'Not on a Zoom web-client URL (/wc/...)', messages: [] };
    }
    if (anyMatch(doc, ZOOM.preJoinIndicators) || !anyMatch(doc, ZOOM.inCallIndicators)) {
      return { state: 'not_in_meeting', detail: 'On the join/preview screen or still joining', messages: [] };
    }
    if (!panel) {
      return { state: 'no_chat_panel', detail: 'Open the Zoom chat panel and keep it open', messages: [] };
    }
    const list = queryFirst(panel, ZOOM.messageList);
    if (!list) {
      return { state: 'unsupported_layout', detail: 'Chat panel found but its message list was not recognised', messages: [] };
    }
    const items = itemsOf(list);
    const messages = parseItems(items);
    if (messages.length === 0 && hasTextContent(list)) {
      return { state: 'unsupported_layout', detail: 'Chat list has content but no message structure was recognised', messages: [] };
    }
    return {
      state: 'capturing',
      detail: messages.length ? 'Chat panel open' : 'Chat panel open — no messages yet',
      messages: messages.slice(-MAX_MESSAGE_NODES),
    };
  },

  postChat(ctx, text, opts) {
    return postChatWith(ZOOM_POST, ctx, text, opts);
  },
};

function findZoomPanel(doc: Document): Element | null {
  return findPanel(doc, ZOOM.chatPanel, ZOOM.chatPanelHeadingSelectors, ZOOM.chatPanelHeadingText, ZOOM.chatPanelHeadingContainer);
}

const ZOOM_POST: PostSpec = {
  inspect: (doc, location) => zoomAdapter.inspect(doc, location),
  findPanel: findZoomPanel,
  inputSelectors: ZOOM.chatInput,
  sendSelectors: ZOOM.sendButton,
};

function itemsOf(list: Element): Element[] {
  for (const sel of ZOOM.item) {
    const found = Array.from(list.querySelectorAll(sel));
    if (found.length) return found;
  }
  // aria-label fallback: any element in the list whose aria-label looks like a chat item.
  return Array.from(list.querySelectorAll('[aria-label]')).filter((e) =>
    ZOOM.ariaLabelPattern.test(e.getAttribute('aria-label') ?? ''),
  );
}

export function classifyReceiver(receiver: string | null): MessageScope {
  if (!receiver) return 'ambiguous';
  const r = normalizeWhitespace(receiver).replace(/^to\s+/i, '');
  if (ZOOM.privateMarkers.test(r)) return 'private';
  if (ZOOM.selfNames.test(r)) return 'private';
  if (ZOOM.everyoneReceiver.test(r)) return 'everyone';
  return 'ambiguous';
}

function partText(item: Element, selector: string): string | null {
  const el = item.querySelector(selector);
  if (!el) return null;
  const t = normalizeWhitespace(el.textContent ?? '');
  return t || null;
}

function nativeIdOf(item: Element): string | null {
  for (const a of ZOOM.nativeIdAttrs) {
    const v = item.getAttribute(a) ?? item.querySelector(`[${a}]`)?.getAttribute(a);
    if (v) return v;
  }
  const id = item.id;
  if (id && id.startsWith(ZOOM.nativeIdPrefix)) return id.slice(ZOOM.nativeIdPrefix.length) || null;
  return null;
}

interface Header {
  sender: string | null;
  receiver: string | null;
  time: string | null;
}

function parseItems(items: Element[]): ParsedMessage[] {
  const out: ParsedMessage[] = [];
  let prev: Header | null = null;
  for (const item of items) {
    let sender = partText(item, ZOOM.sender);
    let receiver = partText(item, ZOOM.receiver);
    let time = partText(item, ZOOM.time);
    const textEl = item.querySelector(ZOOM.text);
    let text = textEl ? visibleText(textEl) : '';

    if (!sender && !textEl) {
      // aria-label fallback: "<sender> to <receiver>, <time>, <text>"
      const m = ZOOM.ariaLabelPattern.exec(item.getAttribute('aria-label') ?? '');
      if (!m) continue;
      sender = normalizeWhitespace(m[1] ?? '') || null;
      receiver = normalizeWhitespace(m[2] ?? '') || null;
      time = normalizeWhitespace(m[3] ?? '') || null;
      text = normalizeWhitespace(m[4] ?? '');
    }

    let header: Header;
    if (sender) {
      header = { sender, receiver, time };
    } else if (prev) {
      // Grouped follow-up: inherit sender/receiver; keep own time if shown.
      header = { sender: prev.sender, receiver: prev.receiver, time: time ?? prev.time };
    } else {
      header = { sender: null, receiver: null, time };
    }
    prev = header;
    if (!textEl && !text) continue;

    const name = header.sender ?? '';
    out.push({
      nativeId: (() => {
        const n = nativeIdOf(item);
        return n ? clip(n, 200) : null;
      })(),
      authorName: clip(name || 'Unknown', 120),
      authorId: null,
      identityQuality: name ? 'display_name' : 'unknown',
      timeLabel: header.time ? clip(header.time, 64) : null,
      text,
      scope: name ? classifyReceiver(header.receiver) : 'ambiguous',
      isSelf: ZOOM.selfNames.test(name),
    });
  }
  return out;
}
