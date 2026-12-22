import { defineConfig, mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// Unit tests for the server-side shell logic, pure screen logic and the monitoring libraries;
// component tests (.tsx) set `@vitest-environment happy-dom` themselves (config screens, grammars,
// monitoring). Screens are covered end to end by Playwright (e2e/).
export default mergeConfig(
  spurTestConfig({ coverageThreshold: 80 }),
  defineConfig({
    test: {
      include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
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
