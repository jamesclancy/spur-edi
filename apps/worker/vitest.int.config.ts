import { defineConfig } from 'vitest/config';

// The local worker against Testcontainers DynamoDB Local, OpenSearch, the S3 server and
// ElasticMQ on random host ports (section 17), started by the WP-313 setup of
// packages/adapters-aws; each test uses its own table, bucket and queues.
export default defineConfig({
  test: {
    include: ['test/int/**/*.int.test.ts', 'test/chaos/**/*.int.test.ts'],
    globalSetup: [
      '../../packages/adapters-aws/test/global-setup.ts',
      // PostgreSQL for the dev seed test (test/int/dev-seed.int.test.ts).
      '../../packages/db/test/global-setup.ts',
    ],
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
