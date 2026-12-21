import { spurTestConfig } from '../../vitest.shared.ts';

const config = spurTestConfig({ coverageThreshold: 80 });

// Integration tests need Docker (Testcontainers); `pnpm test:int` runs them (vitest.int.config.ts).
export default {
  ...config,
  test: { ...config.test, exclude: [...(config.test?.exclude ?? []), 'test/**/*.int.test.ts'] },
};
