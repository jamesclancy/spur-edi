import { spurTestConfig } from '../../vitest.shared.ts';

const config = spurTestConfig({ coverageThreshold: 80 });

// Integration tests need containers or a long run; `pnpm test:int` runs them (vitest.int.config.ts).
export default {
  ...config,
  test: { ...config.test, exclude: [...(config.test?.exclude ?? []), 'test/**/*.int.test.ts'] },
};
