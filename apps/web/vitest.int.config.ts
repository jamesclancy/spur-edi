import { defineConfig } from 'vitest/config';

// Integration tests (WP-718, Q-932): the console against the API built by `buildApi`, over
// Testcontainers PostgreSQL on a random host port, started once per run by test/global-setup.ts.
export default defineConfig({
  // One graphql instance for Pothos and the tests, as in apps/api.
  resolve: { alias: [{ find: /^graphql$/, replacement: 'graphql/index.js' }] },
  test: {
    include: ['test/**/*.int.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    env: { TZ: 'America/New_York' },
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
