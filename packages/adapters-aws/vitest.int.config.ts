import { defineConfig } from 'vitest/config';

// Integration tests against a Testcontainers OpenSearch on a random host port (section 17).
// One container per run (test/global-setup.ts); tests isolate by random tenant ids.
export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 300_000,
  },
});
