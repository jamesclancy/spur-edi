import { defineConfig, mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// Unit tests for the server-side shell logic, component tests for config screens (happy-dom,
// per file), and Playwright for the rest (e2e/).
export default mergeConfig(
  spurTestConfig({ coverageThreshold: 80 }),
  defineConfig({
    test: {
      include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
      coverage: {
        include: ['src/proxy.ts', 'src/lib/**/*.ts', 'src/server/**/*.ts', 'src/app/**/route.ts'],
        exclude: ['src/gql/**'],
      },
    },
  }),
);
