/* global console, process */
// Builds the unpacked MV3 extension into apps/extension/build/.
// Usage: node scripts/build.mjs   (from apps/extension, or via `npm run build -w apps/extension`)
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng } from './png.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'build');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'icons'), { recursive: true });

const sharedSrc = join(root, '..', '..', 'packages', 'shared', 'src');

/**
 * @stagehand/shared is a barrel (index.ts re-exports zod schemas too). Its modules are pure
 * declarations, so we tell esbuild they are side-effect free: bundles then only include the
 * shared modules they actually use. This keeps zod (~450 KB) out of content.js, which is
 * injected into every frame of the meeting tab.
 */
const sharedPure = {
  name: 'shared-side-effect-free',
  setup(b) {
    b.onResolve({ filter: /^@stagehand\/shared$/ }, () => ({ path: join(sharedSrc, 'index.ts'), sideEffects: false }));
    b.onResolve({ filter: /^\.\.?\// }, (args) => {
      if (!args.importer.startsWith(sharedSrc)) return undefined;
      return { path: join(dirname(args.importer), args.path.replace(/\.js$/, '.ts')), sideEffects: false };
    });
  },
};

const common = {
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['chrome116'],
  minify: true,
  legalComments: 'none',
  logLevel: 'warning',
  plugins: [sharedPure],
  define: { 'process.env.NODE_ENV': '"production"' },
};

const result = await build({
  ...common,
  entryPoints: {
    background: join(root, 'src/background/index.ts'),
    content: join(root, 'src/content/index.ts'),
    popup: join(root, 'src/popup/popup.ts'),
    prompt: join(root, 'src/prompt/index.ts'),
  },
  outdir: out,
  metafile: true,
});

// Guard: the content script must not pull in zod.
const contentInputs = Object.keys(result.metafile.outputs[Object.keys(result.metafile.outputs).find((k) => k.endsWith('content.js'))].inputs);
if (contentInputs.some((p) => p.includes('node_modules/zod'))) {
  console.error('content.js unexpectedly bundles zod:', contentInputs.filter((p) => p.includes('zod')).slice(0, 5));
  process.exit(1);
}

copyFileSync(join(root, 'src/popup/popup.html'), join(out, 'popup.html'));
copyFileSync(join(root, 'src/popup/popup.css'), join(out, 'popup.css'));

/**
 * The Stagehand mark, the same drawing as apps/hub/public/logo.svg: three strips of spike tape
 * laid as an S, in a 32-unit box. Solid fills only. Each strip is [x, y, w, h, degrees, cx, cy, rgb].
 */
const MARK = [
  [6.5, 1.5, 24, 10, -5, 18.5, 6.5, [0x23, 0x23, 0x23]],
  [1.5, 20.5, 24, 10, -5, 13.5, 25.5, [0x23, 0x23, 0x23]],
  [0.5, 11, 31, 10, 37, 16, 16, [0x7b, 0x7b, 0x7b]],
];
const PAPER = [0xee, 0xee, 0xee];

function inRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

/**
 * Rasterises the mark on a paper tile (so it reads on light and dark toolbars), 5×5 supersampled.
 * @param {number} size
 */
function renderMark(size) {
  const px = new Uint8Array(size * size * 4);
  const S = 5;
  // The mark sits a little inside the tile.
  const scale = 0.8;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sum = [0, 0, 0];
      let inside = 0;
      for (let sy = 0; sy < S; sy++) {
        for (let sx = 0; sx < S; sx++) {
          const tu = ((x + (sx + 0.5) / S) / size) * 32;
          const tv = ((y + (sy + 0.5) / S) / size) * 32;
          if (!inRoundRect(tu, tv, 0, 0, 32, 32, 6)) continue;
          inside++;
          const u = (tu - 16) / scale + 16;
          const v = (tv - 16) / scale + 16;
          let colour = PAPER;
          for (const [rx, ry, rw, rh, deg, cx, cy, rgb] of MARK) {
            const a = (-deg * Math.PI) / 180;
            const dx = u - cx;
            const dy = v - cy;
            const lx = cx + dx * Math.cos(a) - dy * Math.sin(a);
            const ly = cy + dx * Math.sin(a) + dy * Math.cos(a);
            if (inRoundRect(lx, ly, rx, ry, rx + rw, ry + rh, 1.5)) colour = rgb;
          }
          for (let c = 0; c < 3; c++) sum[c] += colour[c];
        }
      }
      const i = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) px[i + c] = inside ? Math.round(sum[c] / inside) : 0;
      px[i + 3] = Math.round((inside / (S * S)) * 255);
    }
  }
  return px;
}

const icons = {};
for (const size of [16, 32, 48, 128]) {
  writeFileSync(join(out, 'icons', `icon-${size}.png`), encodePng(size, size, renderMark(size)));
  icons[size] = `icons/icon-${size}.png`;
}

const manifest = {
  manifest_version: 3,
  name: 'Stagehand capture',
  short_name: 'Stagehand',
  version: pkg.version,
  description:
    'Forwards Google Meet / Zoom Web App chat (everyone-visible messages only) to your Stagehand workshop server while you press Start.',
  minimum_chrome_version: '116',
  icons,
  action: { default_title: 'Stagehand capture', default_popup: 'popup.html', default_icon: { 16: icons[16], 32: icons[32] } },
  background: { service_worker: 'background.js' },
  // The join prompt: a small always-on script in the top frame of Meet tabs. The capture script itself is still injected only on Start.
  content_scripts: [{ matches: ['https://meet.google.com/*'], js: ['prompt.js'], run_at: 'document_idle', all_frames: false }],
  // No `tabs` permission: host permissions below already expose URL/title of meeting tabs only.
  permissions: ['storage', 'scripting', 'alarms'],
  // Meeting origins only. Zoom Web App runs at app.zoom.us/wc/..., pwa.zoom.us/wc/... or <vanity>.zoom.us/wc/...
  host_permissions: ['https://meet.google.com/*', 'https://app.zoom.us/*', 'https://*.zoom.us/*'],
  // The Stagehand server origin is requested at pairing time (only that one origin).
  optional_host_permissions: ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*'],
  content_security_policy: { extension_pages: "script-src 'self'; object-src 'self'" },
};
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

console.log(`built ${pkg.name}@${pkg.version} → ${out}`);
