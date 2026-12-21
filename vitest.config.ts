import { defineConfig } from 'vitest/config';

// Runs every workspace package's tests from the root (`pnpm exec vitest`).
// Per-package coverage thresholds live in each package's vitest.config.ts via
// spurTestConfig() and apply when Turborepo runs the package's `test` task.
export default defineConfig({
  test: {
    projects: [
      'apps/*/vitest.config.ts',
      'packages/*/vitest.config.ts',
      'tools/*/vitest.config.ts',
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'lcov'],
    },
  },
});
