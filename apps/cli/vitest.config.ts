import { mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// bin.ts is the two-line entry point; the tests run main() in-process and bin.ts as a child.
export default mergeConfig(spurTestConfig({ coverageThreshold: 80 }), {
  test: { coverage: { exclude: ['src/bin.ts'] } },
});
