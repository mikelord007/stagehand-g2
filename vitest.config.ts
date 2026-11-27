import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      'packages/shared',
      'packages/fixtures',
      'apps/server',
      'apps/hub',
      'apps/extension',
    ],
  },
});
