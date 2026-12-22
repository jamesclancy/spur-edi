import { defineConfig } from 'vitest/config';

// Integration tests against the twins pinned in docker/compose.yaml, started with Testcontainers
// on random host ports (section 17), and the WP-405 http-in handler on a random local port.
export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
