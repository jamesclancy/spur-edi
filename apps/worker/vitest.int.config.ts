import { defineConfig } from 'vitest/config';

// The local worker against Testcontainers DynamoDB Local, OpenSearch, the S3 server and
// ElasticMQ on random host ports (section 17); each test uses its own table, bucket and queues.
export default defineConfig({
  test: {
    include: ['test/int/**/*.int.test.ts'],
    globalSetup: ['test/int/global-setup.ts'],
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
