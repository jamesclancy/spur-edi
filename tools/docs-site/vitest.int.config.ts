import { defineConfig } from 'vitest/config';

// The UN/EDIFACT walkthrough (WP-919) imported into Testcontainers PostgreSQL (packages/db global
// setup, random host port) and run through the local worker on memory adapters, as
// `pnpm dev:lite` runs it (section 17).
export default defineConfig({
  // One graphql instance for @spur/graphql, which the API's bundle import loads (as apps/api does).
  resolve: { alias: [{ find: /^graphql$/, replacement: 'graphql/index.js' }] },
  test: {
    include: ['test/**/*.int.test.ts'],
    globalSetup: ['../../packages/db/test/global-setup.ts'],
    testTimeout: 180_000,
    hookTimeout: 300_000,
  },
});
