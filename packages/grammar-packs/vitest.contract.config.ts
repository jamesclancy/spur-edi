import { defineConfig } from 'vitest/config';

// `test:contract`: no D96A pack is committed, and a locally generated one matches its manifest
// and, where the cached UNECE sources are present, a byte-for-byte regeneration (WP-111, Q-1095).
export default defineConfig({
  test: {
    include: ['test/contract/**/*.test.ts'],
    testTimeout: 60_000,
    coverage: { enabled: false },
  },
});
