import { spurTestConfig } from '../../vitest.shared.ts';

const config = spurTestConfig({ coverageThreshold: 80 });

// compile.ts and publish.ts read PostgreSQL: they are covered by `pnpm test:int`
// (Testcontainers, vitest.int.config.ts), not by the unit run.
export default {
  ...config,
  test: {
    ...config.test,
    exclude: [...(config.test?.exclude ?? []), 'test/**/*.int.test.ts'],
    coverage: {
      ...config.test?.coverage,
      exclude: [
        ...(config.test?.coverage?.exclude ?? []),
        'src/compile.ts',
        'src/publish.ts',
        'src/index.ts',
      ],
    },
  },
};
