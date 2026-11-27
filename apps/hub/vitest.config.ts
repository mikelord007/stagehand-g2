import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    name: 'hub',
    // Same as 'jsdom' but loads this package's pinned jsdom (Node 22.14 compatible).
    environment: './test/jsdom-environment.ts',
    include: ['test/**/*.test.{ts,tsx}'],
    setupFiles: ['./test/setup.ts'],
    restoreMocks: true,
  },
});
