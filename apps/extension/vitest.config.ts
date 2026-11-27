import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'extension',
    include: ['test/**/*.test.ts'],
    // Same as 'jsdom' but loads this package's pinned jsdom (see test/jsdom-environment.ts).
    environment: './test/jsdom-environment.ts',
  },
});
