import { HOURGLASS, type GlassesPage } from '@stagehand/shared';

/**
 * G2 page geometry (576×288 canvas). The wearer looks at a room through this, so the page is a
 * few words at the top-left, one small action at the bottom-left, and nothing in the middle.
 *
 *   y   0 ┌──────────────────────────────────────────┐
 *         │ hdr  (id 1) where things stand, one line  │  h 36
 *   y  36 │ body (id 2) at most two lines             │  h 64
 *   y 100 │                                           │
 *         │            (empty: the real world)        │
 *         │                                           │
 *         │┌ menu (id 4) ─┐                           │  1–2 rows of 40px, bottom-aligned,
 *         ││ Next section │  foot (id 3) dim note     │  only as wide as its longest label
 *   y 288 └┴──────────────┴───────────────────────────┘
 *
 * Follows the Even OS 2.0 guidelines for the app (background) layer:
 *  - edge-to-edge: content sits against the screen edges, no outer frame or margin;
 *  - selection list: the outline hugs the selected row and is the only outline on screen;
 *  - one firmware font at one size, so hierarchy is position + brightness (the note is dimmed);
 *  - 6px corner radius wherever a corner is drawn.
 */
export const RADIUS = 6;
/** Height of one native list row, and how many are visible before the list scrolls. */
export const ROW_H = 40;
export const VISIBLE_ROWS = 2;
/** Rough advance of one glyph of the firmware font, used only to size the menu to its labels. */
const GLYPH_W = 10;
const ROW_PAD = 12;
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

export interface ImageSpec extends Box {
  containerID: number;
  containerName: string;
}

export interface PageSpec {
  containerTotalNum: number;
  textObject: TextSpec[];
  listObject: ListSpec[];
  imageObject: ImageSpec[];
}

export type TextSlot = 'header' | 'body' | 'footer';

export const TEXT_SLOTS: Record<TextSlot, { id: number; name: string; box: Box; textColor?: number; padding: number }> = {
  header: { id: 1, name: 'hdr', box: { xPosition: 0, yPosition: 0, width: 576, height: 36 }, padding: 4 },
  body: { id: 2, name: 'body', box: { xPosition: 0, yPosition: 36, width: 576, height: 64 }, padding: 4 },
  // The note's real box sits beside the menu (see noteBox); this is its widest form.
  footer: { id: 3, name: 'foot', box: { xPosition: 0, yPosition: 252, width: 576, height: 36 }, padding: 4, textColor: 2 },
};

export const MENU_SLOT = { id: 4, name: 'menu' } as const;

/** The hourglass before the header (an image container; its pixels are sent after the page is built). */
export const ICON_SLOT = { id: 5, name: 'icon', box: { xPosition: 0, yPosition: 5, width: HOURGLASS.width, height: HOURGLASS.height } } as const;
const ICON_GAP = 8;

export function hasIcon(page: GlassesPage): boolean {
  return page.icon !== null && page.icon !== undefined;
}

/** Menu box: bottom-left, as tall as its visible rows and as wide as its longest label. */
export function menuBox(labels: string[]): Box {
  const longest = labels.reduce((n, l) => Math.max(n, l.length), 1);
  const width = Math.min(CANVAS.width, Math.max(72, longest * GLYPH_W + ROW_PAD * 2));
  const height = Math.min(Math.max(labels.length, 1), VISIBLE_ROWS) * ROW_H;
  return { xPosition: 0, yPosition: CANVAS.height - height, width, height };
}

/** The dim note shares the bottom row with the menu, to its right. */
export function noteBox(menu: Box): Box {
  const x = Math.min(menu.xPosition + menu.width + 12, CANVAS.width - 120);
  return { xPosition: x, yPosition: 252, width: CANVAS.width - x, height: 36 };
}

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
  return items;
}

export function slotText(page: GlassesPage, slot: TextSlot): string {
  return page[slot];
}

export function pageToSpec(page: GlassesPage): PageSpec {
  const names = menuItems(page);
  const menu = menuBox(names);
  const icon = hasIcon(page);
  const textObject: TextSpec[] = (Object.keys(TEXT_SLOTS) as TextSlot[]).map((slot) => {
    const d = TEXT_SLOTS[slot];
    const spec: TextSpec = {
      ...(slot === 'footer' && names.length > 0 ? noteBox(menu) : slot === 'header' && icon ? { ...d.box, xPosition: HOURGLASS.width + ICON_GAP, width: d.box.width - HOURGLASS.width - ICON_GAP } : d.box),
      containerID: d.id,
      containerName: d.name,
      content: clampText(slotText(page, slot)),
      // With nothing to select there is no list at all: the header takes the taps instead.
      isEventCapture: names.length === 0 && slot === 'header' ? 1 : 0,
      borderWidth: 0,
      borderColor: 0,
      borderRadius: 0,
      paddingLength: d.padding,
    };
    if (d.textColor !== undefined) spec.textColor = d.textColor;
    return spec;
  });
  const listObject: ListSpec[] = names.length === 0 ? [] : [
    {
      ...menu,
      containerID: MENU_SLOT.id,
      containerName: MENU_SLOT.name,
      isEventCapture: 1,
      // Even OS "selection list": the list has no frame; the firmware outlines the selected row,
      // which is the only outlined element on screen.
      borderWidth: 0,
      borderColor: 0,
      borderRadius: RADIUS,
      paddingLength: 0,
      itemContainer: { itemCount: names.length, itemWidth: menu.width, isItemSelectBorderEn: 1, itemName: names },
    },
  ];
  const imageObject: ImageSpec[] = icon ? [{ ...ICON_SLOT.box, containerID: ICON_SLOT.id, containerName: ICON_SLOT.name }] : [];
  return { containerTotalNum: textObject.length + listObject.length + imageObject.length, textObject, listObject, imageObject };
}

/** Returns a list of violated SDK limits (empty = valid). Used by the renderer and tests. */
export function validateSpec(spec: PageSpec): string[] {
  const errs: string[] = [];
  const all = [...spec.textObject, ...spec.listObject, ...spec.imageObject.map((i) => ({ ...i, isEventCapture: 0 as const }))];
  if (spec.imageObject.length > LIMITS.maxImage) errs.push('too many image containers');
  for (const i of spec.imageObject) if (i.width < 20 || i.width > 288 || i.height < 20 || i.height > 144) errs.push(`image size out of range: ${i.containerName}`);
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
