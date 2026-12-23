import { mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

export default mergeConfig(spurTestConfig({ coverageThreshold: 80 }), {
  // lambda.ts is the thin entry point; the modules it calls are tested.
  test: { coverage: { exclude: ['src/lambda.ts'] } },
});
