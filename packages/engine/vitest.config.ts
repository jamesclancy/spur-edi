import { defineConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// The whole-pipeline budget tests (WP-309b) push thousands of documents through every stage. They run
// alone, one file at a time, after every other test file of the package, so they never take CPU from
// tests with a time limit, such as the script runtime's CPU and memory limits (REQ-SCR-003).
const shared = spurTestConfig({ coverageThreshold: 80 });
const { coverage, ...common } = shared.test ?? {};
const budget = 'test/budget/**/*.test.ts';

export default defineConfig({
  test: {
    coverage,
    projects: [
      {
        test: {
          ...common,
          name: 'engine',
          exclude: [...(common.exclude ?? []), budget],
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          ...common,
          name: 'budget',
          include: [budget],
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
