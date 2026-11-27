import { normalizeWhitespace } from '@stagehand/shared';

/** Elements whose text never belongs to a chat message (buttons, icons, hidden helpers). */
const SKIP_TEXT = 'button, [role="button"], [aria-hidden="true"], script, style, template, svg, [hidden]';

/**
 * Visible-ish text of an element: concatenated text nodes, skipping buttons,
 * aria-hidden decorations and hidden nodes. jsdom has no layout (no innerText),
 * so this deliberately avoids layout-dependent APIs.
 */
export function visibleText(el: Element): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        parts.push(child.nodeValue ?? '');
      } else if (child.nodeType === 1) {
        const e = child as Element;
        if (e.matches(SKIP_TEXT)) continue;
        if (e.tagName === 'BR') parts.push('\n');
        else {
          parts.push(' ');
          walk(e);
          parts.push(' ');
        }
      }
    }
  };
  if (!el.matches(SKIP_TEXT)) walk(el);
  return normalizeWhitespace(parts.join(''));
}

/** Normalised textContent (includes button labels); for state detection only. */
export function rawText(el: Element): string {
  return normalizeWhitespace(el.textContent ?? '');
}

export function queryFirst(root: ParentNode, selectors: readonly string[]): Element | null {
  for (const s of selectors) {
    const el = root.querySelector(s);
    if (el) return el;
  }
  return null;
}

export function anyMatch(root: ParentNode, selectors: readonly string[]): boolean {
  return queryFirst(root, selectors) !== null;
}

/**
 * First element (in `selector` matches) whose text matches one of the patterns.
 * Elements inside (or containing) `exclude` — the chat panel — are ignored so that chat
 * messages typed by participants can never trigger state changes.
 */
export function findText(
  root: ParentNode,
  selector: string,
  patterns: readonly RegExp[],
  exclude: Element | null = null,
): Element | null {
  for (const el of Array.from(root.querySelectorAll(selector))) {
    if (exclude && (exclude.contains(el) || el.contains(exclude))) continue;
    const t = rawText(el);
    if (t && patterns.some((p) => p.test(t))) return el;
  }
  return null;
}

/**
 * Locate a panel either by direct selectors or by a heading text → closest container.
 * Always re-queried from the document root so a replaced panel is picked up.
 */
export function findPanel(
  doc: Document,
  selectors: readonly string[],
  headingSelectors: string,
  headingText: RegExp,
  headingContainer: string,
): Element | null {
  const direct = queryFirst(doc, selectors);
  if (direct) return direct;
  for (const h of Array.from(doc.querySelectorAll(headingSelectors))) {
    if (headingText.test(rawText(h))) {
      return h.closest(headingContainer) ?? h.parentElement;
    }
  }
  return null;
}

/** True if any element child of `list` has non-empty visible text. */
export function hasTextContent(list: Element): boolean {
  return visibleText(list).length > 0;
}

export function clip(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max);
}
