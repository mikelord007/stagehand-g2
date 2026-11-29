import type { GlassesPage } from '@stagehand/shared';

/**
 * Fixed G2 page geometry (576×288 canvas). Four containers on every page so
 * layout changes are only ever "different menu items", and text changes can be
 * applied in place with textContainerUpgrade.
 *
 *   y   0 ┌──────────────────────────────────────────┐
 *         │ hdr  (id 1) status · total remaining      │  h 36
 *   y  36 ├──────────────────────────────────────────┤
 *         │ body (id 2) section / alert / question    │  h 140 (≈5 lines)
 *   y 176 ├──────────────────────────────────────────┤
 *         │ menu (id 4) native list, isEventCapture=1 │  h 80 (exactly 2 rows, scrolls; no border)
 *   y 256 ├──────────────────────────────────────────┤
 *         │ foot (id 3) chat / AI status, dim         │  h 30
 *   y 288 └──────────────────────────────────────────┘
 *
 * Follows the Even OS 2.0 guidelines for the app (background) layer:
 *  - edge-to-edge: every container spans the full 576px, no outer frame or margin;
 *  - focus-based navigation: nothing is outlined except the selected menu row;
 *  - one firmware font at one size, so hierarchy is position + brightness (the footer is dimmed);
 *  - 6px corner radius wherever a corner is drawn.
 */
export const RADIUS = 6;
export const CANVAS = { width: 576, height: 288 } as const;

export const LIMITS = {
  maxContainers: 12,
  maxText: 8,
  maxImage: 4,
  maxListItems: 20,
  maxListItemChars: 64,
  maxNameChars: 16,
  maxTextCreate: 1000,
  maxTextUpgrade: 2000,
} as const;

export interface Box {
  xPosition: number;
  yPosition: number;
  width: number;
  height: number;
}

export interface TextSpec extends Box {
  containerID: number;
  containerName: string;
  content: string;
  isEventCapture: 0 | 1;
  borderWidth: number;
  borderColor: number;
  borderRadius: number;
  paddingLength: number;
  textColor?: number;
}

export interface ListSpec extends Box {
  containerID: number;
  containerName: string;
  isEventCapture: 0 | 1;
  borderWidth: number;
  borderColor: number;
  borderRadius: number;
  paddingLength: number;
  itemContainer: { itemCount: number; itemWidth: number; isItemSelectBorderEn: 0 | 1; itemName: string[] };
}

export interface PageSpec {
  containerTotalNum: number;
  textObject: TextSpec[];
  listObject: ListSpec[];
}

export type TextSlot = 'header' | 'body' | 'footer';

export const TEXT_SLOTS: Record<TextSlot, { id: number; name: string; box: Box; textColor?: number; padding: number }> = {
  header: { id: 1, name: 'hdr', box: { xPosition: 0, yPosition: 0, width: 576, height: 36 }, padding: 4 },
  body: { id: 2, name: 'body', box: { xPosition: 0, yPosition: 36, width: 576, height: 140 }, padding: 6 },
  footer: { id: 3, name: 'foot', box: { xPosition: 0, yPosition: 258, width: 576, height: 30 }, padding: 4, textColor: 2 },
};

export const MENU_SLOT = {
  id: 4,
  name: 'menu',
  box: { xPosition: 0, yPosition: 176, width: 576, height: 80 },
} as const;

/** Text sent on create/rebuild (≤1000 chars). Empty strings become a space so the container exists. */
export function clampText(s: string, max: number = LIMITS.maxTextCreate): string {
  const t = s.length > max ? `${s.slice(0, max - 1)}…` : s;
  return t.length === 0 ? ' ' : t;
}

export function menuItems(page: GlassesPage): string[] {
  const items = page.menu.slice(0, LIMITS.maxListItems).map((m) => {
    const label = m.label.trim() || '—';
    return label.length > LIMITS.maxListItemChars ? `${label.slice(0, LIMITS.maxListItemChars - 1)}…` : label;
  });
  return items.length ? items : ['—'];
}

export function slotText(page: GlassesPage, slot: TextSlot): string {
  return page[slot];
}

export function pageToSpec(page: GlassesPage): PageSpec {
  const textObject: TextSpec[] = (Object.keys(TEXT_SLOTS) as TextSlot[]).map((slot) => {
    const d = TEXT_SLOTS[slot];
    const spec: TextSpec = {
      ...d.box,
      containerID: d.id,
      containerName: d.name,
      content: clampText(slotText(page, slot)),
      isEventCapture: 0,
      borderWidth: 0,
      borderColor: 0,
      borderRadius: 0,
      paddingLength: d.padding,
    };
    if (d.textColor !== undefined) spec.textColor = d.textColor;
    return spec;
  });
  const names = menuItems(page);
  const listObject: ListSpec[] = [
    {
      ...MENU_SLOT.box,
      containerID: MENU_SLOT.id,
      containerName: MENU_SLOT.name,
      isEventCapture: 1,
      // Even OS "focus based navigation": only one outlined element per view. The list itself has
      // no border; the firmware outlines the selected row (the single actionable target).
      borderWidth: 0,
      borderColor: 0,
      borderRadius: RADIUS,
      paddingLength: 0,
      itemContainer: { itemCount: names.length, itemWidth: MENU_SLOT.box.width, isItemSelectBorderEn: 1, itemName: names },
    },
  ];
  return { containerTotalNum: textObject.length + listObject.length, textObject, listObject };
}

/** Returns a list of violated SDK limits (empty = valid). Used by the renderer and tests. */
export function validateSpec(spec: PageSpec): string[] {
  const errs: string[] = [];
  const all = [...spec.textObject, ...spec.listObject];
  if (all.length > LIMITS.maxContainers) errs.push(`too many containers (${all.length})`);
  if (spec.textObject.length > LIMITS.maxText) errs.push('too many text containers');
  if (spec.containerTotalNum !== all.length) errs.push('containerTotalNum mismatch');
  const capture = all.filter((c) => c.isEventCapture === 1).length;
  if (capture !== 1) errs.push(`exactly one container must capture events (got ${capture})`);
  const names = new Set<string>();
  const ids = new Set<number>();
  for (const c of all) {
    if (c.containerName.length > LIMITS.maxNameChars) errs.push(`name too long: ${c.containerName}`);
    if (names.has(c.containerName)) errs.push(`duplicate name: ${c.containerName}`);
    if (ids.has(c.containerID)) errs.push(`duplicate id: ${c.containerID}`);
    names.add(c.containerName);
    ids.add(c.containerID);
    if (c.xPosition < 0 || c.yPosition < 0 || c.xPosition + c.width > CANVAS.width || c.yPosition + c.height > CANVAS.height) {
      errs.push(`out of canvas: ${c.containerName}`);
    }
  }
  for (const t of spec.textObject) if (t.content.length > LIMITS.maxTextCreate) errs.push(`text too long: ${t.containerName}`);
  for (const l of spec.listObject) {
    const items = l.itemContainer.itemName;
    if (items.length > LIMITS.maxListItems) errs.push('too many list items');
    if (items.some((i) => i.length > LIMITS.maxListItemChars)) errs.push('list item too long');
    if (l.itemContainer.itemCount !== items.length) errs.push('itemCount mismatch');
  }
  return errs;
}
