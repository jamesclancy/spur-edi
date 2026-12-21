import { defineConfig } from 'vitest/config';

// Integration tests against a Testcontainers DynamoDB Local on a random host port (section 17).
// One container per run (test/global-setup.ts); each test file creates its own table.
export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
