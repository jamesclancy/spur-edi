import { defineConfig } from 'vitest/config';

// Integration tests against the atmoz/sftp twin pinned in docker/compose.yaml, started with
// Testcontainers on a random host port (section 17). `pnpm test:int` runs them.
export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
