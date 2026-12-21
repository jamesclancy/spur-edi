import { spurTestConfig } from '../../vitest.shared.ts';

const config = spurTestConfig({ coverageThreshold: 80 });

// Integration tests need Docker (Testcontainers); `pnpm test:int` runs them (vitest.int.config.ts).
// DynamoItemTable only talks to DynamoDB, so the TrackingStore suite against DynamoDB Local in
// test:int covers it rather than unit coverage.
export default {
  ...config,
  test: {
    ...config.test,
    exclude: [...(config.test?.exclude ?? []), 'test/**/*.int.test.ts'],
    coverage: {
      ...config.test?.coverage,
      exclude: [
        ...(config.test?.coverage?.exclude ?? []),
        'src/dynamo-item-table.ts',
        'src/index.ts',
      ],
    },
  },
};
