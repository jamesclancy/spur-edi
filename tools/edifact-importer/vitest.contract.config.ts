import { defineConfig } from 'vitest/config';

// `test:contract`: the pack checks on the invented fixtures, and a byte-for-byte regeneration
// check where the UNECE D.96A sources are present (WP-111, Q-031, Q-1095).
export default defineConfig({
  test: {
    include: ['test/contract/**/*.test.ts'],
    testTimeout: 60_000,
    coverage: { enabled: false },
  },
});
