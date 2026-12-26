import { mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

export default mergeConfig(spurTestConfig({ coverageThreshold: 80 }), {
  // lambda.ts is the thin entry point; the modules it calls are tested.
  test: {
    // Integration tests need Docker; `pnpm test:int` runs them (vitest.int.config.ts).
    exclude: ['**/node_modules/**', '**/dist/**', 'test/**/*.int.test.ts'],
    coverage: { exclude: ['src/lambda.ts'] },
  },
});
