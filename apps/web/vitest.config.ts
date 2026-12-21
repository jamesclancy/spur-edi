import { defineConfig, mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// Unit tests for the server-side shell logic; screens are covered by Playwright (e2e/).
export default mergeConfig(
  spurTestConfig({ coverageThreshold: 80 }),
  defineConfig({
    test: {
      coverage: {
        include: ['src/proxy.ts', 'src/lib/**/*.ts', 'src/server/**/*.ts', 'src/app/**/route.ts'],
        exclude: ['src/gql/**'],
      },
    },
  }),
);
