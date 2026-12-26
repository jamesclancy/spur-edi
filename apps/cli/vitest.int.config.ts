import { defineConfig } from 'vitest/config';

// Integration tests (WP-607): Testcontainers PostgreSQL on a random host port (section 17),
// started once per run by test/global-setup.ts; the API runs in the test process.
export default defineConfig({
  // One graphql instance for Pothos and the tests, as in apps/api.
  resolve: { alias: [{ find: /^graphql$/, replacement: 'graphql/index.js' }] },
  test: {
    include: ['test/**/*.int.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
