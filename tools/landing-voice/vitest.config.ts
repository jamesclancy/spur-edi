import { mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

export default mergeConfig(spurTestConfig({ coverageThreshold: 80 }), {
  test: { coverage: { exclude: ['src/**/*.test.ts', 'src/cli/**', 'src/onnx.ts'] } },
});
