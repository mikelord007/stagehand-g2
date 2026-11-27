import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// `base: './'` keeps every asset URL relative, so the same build works when
// served by the Stagehand server at `/` and inside the Even Hub `.ehpk` package.
export default defineConfig({
  base: './',
  plugins: [react()],
  server: { host: '0.0.0.0', port: 5173, strictPort: true },
  preview: { host: '0.0.0.0', port: 5173 },
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022', sourcemap: false },
});
