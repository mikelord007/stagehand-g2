/** Page checks used by the join prompt. Pure DOM, no chrome APIs, so they can be tested in jsdom. */

interface MeetSelectors {
  meetingPath: RegExp;
  inCallIndicators: readonly string[];
  composerAnchors: readonly string[];
  chatToggle: readonly string[];
}

/** The meeting code from the URL ("abc-defg-hij"), or null on the landing page. */
export function meetingKey(location: { pathname: string }): string | null {
  const m = /^\/([a-z]{3,4}-[a-z]{4}-[a-z]{3,4})(?:[/?#]|$)/i.exec(location.pathname);
  return m ? m[1]!.toLowerCase() : null;
}

export function isInCall(doc: Document, sel: MeetSelectors): boolean {
  return sel.inCallIndicators.some((s) => doc.querySelector(s) !== null);
}

export function isChatOpen(doc: Document, sel: MeetSelectors): boolean {
  return sel.composerAnchors.some((s) => doc.querySelector(s) !== null);
}

/**
 * Open Meet's chat panel if it is closed, by pressing Meet's own chat button.
 * Returns whether the panel is open afterwards (false = the button was not found; the
 * capture then reports "chat panel closed" and you open it yourself).
 */
export async function openChatPanel(doc: Document, sel: MeetSelectors, waitMs = 1200): Promise<boolean> {
  if (isChatOpen(doc, sel)) return true;
  for (const s of sel.chatToggle) {
    const btn = doc.querySelector<HTMLElement>(s);
    if (!btn) continue;
    if (btn.getAttribute('aria-pressed') === 'true') continue;
    btn.click();
    break;
  }
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    if (isChatOpen(doc, sel)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return isChatOpen(doc, sel);
}
