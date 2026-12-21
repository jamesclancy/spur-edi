import { defineConfig } from 'vitest/config';

// Integration tests against a real Docker Compose stack on random host ports.
export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    testTimeout: 600_000,
    hookTimeout: 600_000,
    fileParallelism: false,
  },
});
