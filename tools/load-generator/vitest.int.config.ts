import { defineConfig } from 'vitest/config';

// The NFR-02 local rate check (AC8): 50 files a second for 60 seconds to the folder twin.
export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    testTimeout: 180_000,
  },
});
