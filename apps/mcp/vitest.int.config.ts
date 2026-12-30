import { defineConfig } from 'vitest/config';

// Integration tests (WP-819): mock-oauth2-server in Testcontainers on a random host port.
export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
