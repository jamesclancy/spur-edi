import { defineConfig } from 'vitest/config';

// WP-713: alert delivery against the local stack's twins, Mailpit from Testcontainers on random
// ports and the partner simulator in process (section 17). `pnpm test:int` runs them.
export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 300_000,
  },
});
