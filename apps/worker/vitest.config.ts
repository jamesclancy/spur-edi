import { mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// Integration tests need Docker (Testcontainers); `pnpm test:int` runs them (vitest.int.config.ts).
// src/local.ts only wires signals around startLocalWorker, which the tests start directly.
export default mergeConfig(spurTestConfig({ coverageThreshold: 80 }), {
  test: {
    exclude: ['test/**/*.int.test.ts'],
    coverage: { exclude: ['src/local.ts'] },
  },
});
