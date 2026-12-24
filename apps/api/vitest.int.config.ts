import { defineConfig } from 'vitest/config';

// Integration tests: Testcontainers PostgreSQL, mock-oauth2-server, DynamoDB Local and OpenSearch
// on random host ports (section 17), started once per run by test/global-setup.ts.
export default defineConfig({
  // One graphql instance for Pothos and the tests (see vitest.config.ts).
  resolve: { alias: [{ find: /^graphql$/, replacement: 'graphql/index.js' }] },
  test: {
    include: ['test/**/*.int.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
