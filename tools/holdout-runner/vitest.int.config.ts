import { defineConfig } from 'vitest/config';

// The synthetic set against the local stack: the API and the WP-310 worker in this process on one
// `pnpm dev:lite` adapter set (stack.int.test.ts), and per-scenario queues, API instances and
// worker processes on the compose services (isolation.int.test.ts), all from Testcontainers on
// random host ports (section 17).
export default defineConfig({
  // One graphql instance for the in-process API, as apps/api configures it (graphql 16 has no
  // "exports" map, so Vite would pick its .mjs build beside Node's CommonJS one).
  resolve: { alias: [{ find: /^graphql$/, replacement: 'graphql/index.js' }] },
  test: {
    include: ['test/**/*.int.test.ts'],
    // PostgreSQL, and the compose FTP twin on random ports (WP-314b), shared with their packages.
    globalSetup: [
      '../../packages/db/test/global-setup.ts',
      '../../packages/channels/test/ftp-global-setup.ts',
      // WP-314k: DynamoDB Local, OpenSearch, the S3 server and ElasticMQ for the `local` stack.
      '../../packages/adapters-aws/test/global-setup.ts',
    ],
    testTimeout: 180_000,
    hookTimeout: 300_000,
  },
});
