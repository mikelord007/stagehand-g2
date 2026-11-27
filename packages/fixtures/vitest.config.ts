import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { name: 'fixtures', include: ['test/**/*.test.ts'], passWithNoTests: true } });
