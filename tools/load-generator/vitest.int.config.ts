import { defineConfig } from 'vitest/config';

// The NFR-02 local rate check (WP-408 AC8), and the WP-608 harness: http-in intake, the console
// query mix and the NFR-06 file size check against the local stack (the API and the worker in this
// process on one `pnpm dev:lite` adapter set), with PostgreSQL, OpenSearch and the S3 server from
// Testcontainers on random host ports.
export default defineConfig({
  // One graphql instance for the in-process API, as apps/api configures it (graphql 16 has no
  // "exports" map, so Vite would pick its .mjs build beside Node's CommonJS one).
  resolve: { alias: [{ find: /^graphql$/, replacement: 'graphql/index.js' }] },
  test: {
    include: ['test/**/*.int.test.ts'],
    globalSetup: ['../../packages/db/test/global-setup.ts'],
    testTimeout: 360_000,
    hookTimeout: 300_000,
  },
});
