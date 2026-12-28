import { spurTestConfig } from '../../vitest.shared.ts';

// Section 17: 80% lines and branches for packages/channels (WP-401 AC13).
const config = spurTestConfig({ coverageThreshold: 80 });

// index.ts only re-exports; types.ts and sink.ts hold interfaces only.
export default {
  ...config,
  test: {
    ...config.test,
    // Integration tests need Docker; `pnpm test:int` runs them (vitest.int.config.ts), and
    // `pnpm test:mssql` the opt-in SQL Server test (vitest.mssql.config.ts).
    exclude: [...(config.test?.exclude ?? []), 'test/**/*.int.test.ts', 'test/**/*.mssql.test.ts'],
    coverage: {
      ...config.test?.coverage,
      exclude: [
        ...(config.test?.coverage?.exclude ?? []),
        'src/index.ts',
        'src/types.ts',
        'src/sink.ts',
      ],
    },
  },
};
