import { defineConfig } from 'vitest/config';

// Integration tests against the twins pinned in docker/compose.yaml, started with Testcontainers
// on random host ports (section 17): atmoz/sftp per test file, and pure-ftpd once per run by
// test/ftp-global-setup.ts, where each test works in its own folder. `pnpm test:int` runs them.
export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    globalSetup: ['test/ftp-global-setup.ts'],
    testTimeout: 60_000,
    hookTimeout: 300_000,
  },
});
