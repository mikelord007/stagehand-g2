/* global console, process */
// Builds the unpacked MV3 extension into apps/extension/build/.
// Usage: node scripts/build.mjs   (from apps/extension, or via `npm run build -w apps/extension`)
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng, renderIcon } from './png.mjs';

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

const icons = {};
for (const size of [16, 32, 48, 128]) {
  writeFileSync(join(out, 'icons', `icon-${size}.png`), encodePng(size, size, renderIcon(size)));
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
