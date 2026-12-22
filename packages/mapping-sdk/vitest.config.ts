import { mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// Coverage measures the placeholder entry (index.js) and the SDK runtime (src/runtime). The prelude
// entry only sets sandbox globals; the sandbox driver in packages/script-runtime runs it. API
// Extractor checks run under test:contract.
export default mergeConfig(spurTestConfig({ coverageThreshold: 80 }), {
  test: {
    exclude: ['test/contract/**'],
    coverage: { include: ['index.js', 'src/**/*.ts'] },
  },
});
