import { defineConfig } from 'vitest/config';

// `test:contract`: frozen-schema checksum and schema-to-types drift (WP-006).
export default defineConfig({
  test: {
    include: ['test/contract/**/*.test.ts'],
    coverage: { enabled: false },
  },
});
