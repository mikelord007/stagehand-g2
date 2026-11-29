/**
 * Look of the join prompt: the companion app's toast — a white card with 6px corners on a soft
 * shadow, ink text, one dark button — sitting just above Meet's control bar.
 */
export const PROMPT_CSS = `
:host { all: initial; }
.card {
  position: fixed;
  left: 50%;
  bottom: 96px;
  transform: translateX(-50%);
  z-index: 2147483000;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 12px;
  max-width: min(560px, calc(100vw - 24px));
  padding: 12px 12px 12px 16px;
  background: #ffffff;
  color: #232323;
  border-radius: 6px;
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.22);
  font-family: 'FK Grotesk Neue', 'Hanken Grotesk', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  font-weight: 400;
  -webkit-font-smoothing: antialiased;
  animation: rise 220ms cubic-bezier(0.2, 0.7, 0.2, 1);
}
@keyframes rise {
  from { opacity: 0; transform: translate(-50%, 8px); }
  to { opacity: 1; transform: translate(-50%, 0); }
}
@media (prefers-reduced-motion: reduce) { .card { animation: none; } }
.mark { flex: none; width: 24px; height: 24px; display: block; }
.mark svg { display: block; width: 24px; height: 24px; }
.text { min-width: 0; }
p { margin: 0; }
.title { font-size: 15px; line-height: 20px; letter-spacing: -0.15px; }
.sub { font-size: 13px; line-height: 18px; letter-spacing: -0.13px; color: #7b7b7b; }
.actions { flex: none; display: flex; gap: 6px; margin-left: 4px; }
.btn {
  all: unset;
  box-sizing: border-box;
  height: 36px;
  padding: 0 14px;
  border-radius: 6px;
  background: #f6f6f6;
  color: #232323;
  font: inherit;
  font-size: 15px;
  letter-spacing: -0.15px;
  white-space: nowrap;
  cursor: pointer;
  text-align: center;
}
.btn:hover { background: #e4e4e4; }
.btn.primary { background: #232323; color: #ffffff; }
.btn.primary:hover { background: #3a3a3a; }
.btn:focus-visible { outline: 2px solid #232323; outline-offset: 2px; }
.btn[disabled] { opacity: 0.4; cursor: default; }
.done .title::before {
  content: '';
  display: inline-block;
  width: 8px;
  height: 8px;
  margin-right: 8px;
  background: #4bb956;
}
.failed { background: #fef991; }
.failed .sub { color: #232323; }
@media (max-width: 520px) {
  .card { flex-wrap: wrap; }
  .actions { margin-left: 36px; }
}
`;

/** The Stagehand mark (three strips of tape laid as an S), in ink. */
export function markSvg(doc: Document): SVGElement {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 32 32');
  svg.setAttribute('aria-hidden', 'true');
  const strips: [number, number, number, number, number, number, number, string][] = [
    [6.5, 1.5, 24, 10, -5, 18.5, 6.5, '#232323'],
    [1.5, 20.5, 24, 10, -5, 13.5, 25.5, '#232323'],
    [0.5, 11, 31, 10, 37, 16, 16, '#7b7b7b'],
  ];
  for (const [x, y, w, h, deg, cx, cy, fill] of strips) {
    const r = doc.createElementNS(NS, 'rect');
    r.setAttribute('x', String(x));
    r.setAttribute('y', String(y));
    r.setAttribute('width', String(w));
    r.setAttribute('height', String(h));
    r.setAttribute('fill', fill);
    r.setAttribute('transform', `rotate(${deg} ${cx} ${cy})`);
    svg.append(r);
  }
  return svg;
}
