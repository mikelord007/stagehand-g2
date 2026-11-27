// Bundles the server (and workspace TS packages) into dist/ with esbuild.
// npm dependencies stay external and are installed in production.
import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const external = Object.keys(pkg.dependencies).filter((d) => !d.startsWith('@stagehand/'));

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });
await build({
  entryPoints: { main: 'src/main.ts', bootstrap: 'src/cli/bootstrap.ts', 'replay-http': 'src/cli/replay-http.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  external: [...external, '@anthropic-ai/sdk/*'],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'info',
});
cpSync('migrations', 'dist/migrations', { recursive: true });
console.log('server built → apps/server/dist');
