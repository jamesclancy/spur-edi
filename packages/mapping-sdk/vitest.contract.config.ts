import { defineConfig } from 'vitest/config';

// `test:contract`: API Extractor report check (section 17 contract layer, WP-007 AC3).
export default defineConfig({
  test: {
    include: ['test/contract/**/*.test.ts'],
    coverage: { enabled: false },
    testTimeout: 60_000,
  },
});
