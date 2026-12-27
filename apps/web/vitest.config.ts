import { defineConfig, mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// Unit tests for the server-side shell logic, pure screen logic and the monitoring libraries;
// component tests (.tsx) set `@vitest-environment happy-dom` themselves (config screens, grammars,
// monitoring). Screens are covered end to end by Playwright (e2e/).
export default mergeConfig(
  spurTestConfig({ coverageThreshold: 80 }),
  defineConfig({
    // graphql 16 has no "exports" map: Node loads its CommonJS build for Pothos while Vite would
    // pick the .mjs build for test files. One instance lets tests run the mock API schema in
    // process without "another realm" errors, as in packages/graphql and apps/api.
    resolve: { alias: [{ find: /^graphql$/, replacement: 'graphql/index.js' }] },
    test: {
      include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
      // The console int test needs PostgreSQL: `test:int` runs it (vitest.int.config.ts).
      exclude: ['test/**/*.int.test.ts'],
      env: { TZ: 'America/New_York' },
      coverage: {
        include: [
          'src/proxy.ts',
          'src/lib/**/*.ts',
          'src/components/grammars/grammar-tree.tsx',
          'src/server/**/*.ts',
          'src/app/**/route.ts',
        ],
        exclude: ['src/gql/**'],
      },
    },
  }),
);
