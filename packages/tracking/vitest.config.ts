import { spurTestConfig } from '../../vitest.shared.ts';

const config = spurTestConfig({ coverageThreshold: 80 });

// store.ts is exercised by the TrackingStore contract suite, which runs against the memory
// adapter (packages/adapters-local) and DynamoDB Local (packages/adapters-aws, test:int); a
// table implementation here would duplicate MemoryItemTable.
export default {
  ...config,
  test: {
    ...config.test,
    coverage: {
      ...config.test?.coverage,
      exclude: [...(config.test?.coverage?.exclude ?? []), 'src/store.ts', 'src/index.ts'],
    },
  },
};
