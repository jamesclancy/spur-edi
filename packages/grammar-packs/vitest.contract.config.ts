import { defineConfig } from 'vitest/config';

// `test:contract`: no directory pack is committed, and a locally generated D96A or D01B pack
// matches its manifest and, where the UNECE sources are present, a byte-for-byte regeneration
// (WP-111, WP-826, Q-1095).
export default defineConfig({
  test: {
    include: ['test/contract/**/*.test.ts'],
    testTimeout: 60_000,
    coverage: { enabled: false },
  },
});
