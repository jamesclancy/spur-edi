import { defineConfig } from 'vitest/config';

// `test:contract`: the committed D96A pack against its manifest, and a byte-for-byte
// regeneration where the cached UNECE sources are present (WP-111, Q-031).
export default defineConfig({
  test: {
    include: ['test/contract/**/*.test.ts'],
    testTimeout: 60_000,
    coverage: { enabled: false },
  },
});
