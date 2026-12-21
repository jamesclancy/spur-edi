import { defineConfig, mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// Unit tests for the shell logic and grammar libraries, plus component tests (happy-dom, per
// file) for the grammar tree; screens are covered by Playwright (e2e/).
export default mergeConfig(
  spurTestConfig({ coverageThreshold: 80 }),
  defineConfig({
    test: {
      include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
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
