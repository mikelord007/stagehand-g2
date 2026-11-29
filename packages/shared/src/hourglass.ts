/**
 * The time-left icon on the glasses: a pixel hourglass whose sand shows how much of the workshop
 * remains. Drawn on a whole-pixel grid with 2px strokes and stepped (pixelated) sides, as the
 * Even OS icon rules ask. The same pixels feed the real display and the phone's preview.
 */
export const HOURGLASS = { width: 20, height: 26, levels: 8 } as const;

/** Sand level 0..8 for the time left (8 = all of it, 0 = none or over time). */
export function hourglassLevel(remainingMs: number, totalMs: number): number {
  if (totalMs <= 0 || remainingMs <= 0) return 0;
  return Math.max(1, Math.min(HOURGLASS.levels, Math.ceil((remainingMs / totalMs) * HOURGLASS.levels)));
}

const CX = HOURGLASS.width / 2; // the glass is symmetric around x = 10
const TOP = 2; // rows 0-1 and 24-25 are the caps
const BULB = 11; // rows per bulb
const WAIST = TOP + BULB; // first row of the lower bulb
const SAND_ROWS = 9; // rows of a bulb that sand can fill

/** Half-width of the inside of the glass on row y: 1 at the waist, 6 at the caps. */
function inner(y: number): number {
  const fromWaist = y < WAIST ? WAIST - 1 - y : y - WAIST; // 0 … 10
  return 1 + Math.floor(fromWaist / 2);
}

/** `true` where a pixel is lit; row-major, HOURGLASS.width × HOURGLASS.height. */
export function hourglassBitmap(level: number): boolean[] {
  const { width: W, height: H, levels } = HOURGLASS;
  const lv = Math.max(0, Math.min(levels, Math.round(level)));
  const px = new Array<boolean>(W * H).fill(false);
  const set = (x: number, y: number) => {
    if (x >= 0 && x < W && y >= 0 && y < H) px[y * W + x] = true;
  };
  for (let x = 1; x < W - 1; x++) {
    set(x, 0);
    set(x, 1);
    set(x, H - 2);
    set(x, H - 1);
  }
  // Sand: the upper bulb holds what is left (settled against the waist), the lower bulb what has run through.
  const upperRows = Math.round((lv / levels) * SAND_ROWS);
  const lowerRows = Math.round(((levels - lv) / levels) * SAND_ROWS);
  for (let y = TOP; y < TOP + 2 * BULB; y++) {
    const hw = inner(y);
    // 2px walls just outside the inside width.
    set(CX - hw - 2, y);
    set(CX - hw - 1, y);
    set(CX + hw, y);
    set(CX + hw + 1, y);
    const upper = y < WAIST;
    const filled = upper ? y >= WAIST - upperRows : y >= TOP + 2 * BULB - lowerRows;
    if (filled) for (let x = CX - hw + 1; x < CX + hw - 1; x++) set(x, y);
  }
  return px;
}

/** Gray8 bytes for the glasses (0 = off, 255 = full brightness). */
export function hourglassGray8(level: number): number[] {
  return hourglassBitmap(level).map((on) => (on ? 255 : 0));
}
