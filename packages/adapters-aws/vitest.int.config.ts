import { defineConfig } from 'vitest/config';

// Integration tests against Testcontainers DynamoDB Local and OpenSearch on random host ports
// (section 17). One of each per run (test/global-setup.ts); each tracking test file creates its
// own table, and search tests isolate by random tenant ids.
export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
