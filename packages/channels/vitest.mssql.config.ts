import { defineConfig } from 'vitest/config';

// Opt-in (Q-746 point 3): the `database` adapter suite against a real SQL Server in Microsoft's
// official image, which a human runs with `pnpm test:mssql`; CI uses the recorded fake instead.
export default defineConfig({
  test: {
    include: ['test/**/*.mssql.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 600_000,
  },
});
