import { defineConfig, mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

export default mergeConfig(
  spurTestConfig({ coverageThreshold: 80 }),
  defineConfig({
    test: {
      setupFiles: ['test/setup.ts'],
      // The first test of each file synthesizes ten stacks per environment, while the other
      // files do the same in parallel.
      testTimeout: 60_000,
    },
  }),
);
