/** Text normalisation and lightweight similarity used by dedupe and fallback grouping. */

const INVISIBLE = new RegExp('[' + String.fromCharCode(0x200b, 0x2d, 0x200d, 0xfeff) + ']', 'g');

export function normalizeWhitespace(s: string): string {
  return s.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
}

/** Lowercased, punctuation-light form used for matching (keeps error codes intact). */
export function normalizeForMatch(s: string): string {
  return normalizeWhitespace(s)
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/(.)\1{2,}/g, '$1$1'); // "noooo" -> "noo"
}

/** Display names are not unique identities; this is a best-effort key. */
export function authorKeyFromName(name: string): string {
  return 'name:' + normalizeWhitespace(name).toLowerCase();
}

const STOPWORDS = new Set(
  (
    'a an the and or but if then so to of in on at for with from by is are was were be been am i im ' +
    "i'm me my we our you your it its it's this that these those do does did doing have has had can " +
    "could would should will just still also too very really any some there here what how why when " +
    "where which who whom please thanks thank ok okay hi hey hello yes no not don't dont isn't is't " +
    'getting get got keep keeps step'
  ).split(/\s+/),
);

export function contentTokens(s: string): string[] {
  const norm = normalizeForMatch(s);
  const tokens = norm.match(/[a-z0-9_.:/\\-]+/g) ?? [];
  return tokens
    .map((t) => t.replace(/^[.:/\\-]+|[.:/\\-]+$/g, ''))
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
    .map(stem);
}

function stem(t: string): string {
  if (/\d/.test(t)) return t;
  return t.replace(/(ing|ed|es|s)$/, '') || t;
}

export function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const sa = new Set(a);
  const sb = new Set(b);
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
}

/** Overlap coefficient — better than Jaccard for short vs. long phrasing. */
export function overlap(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const sa = new Set(a);
  const sb = new Set(b);
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / Math.min(sa.size, sb.size);
}

export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

/** FNV-1a 32-bit, hex. Deterministic across browser and Node, no crypto needed. */
export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
