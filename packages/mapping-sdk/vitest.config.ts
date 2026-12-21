import { mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// The package is a d.ts contract plus a placeholder runtime (index.js); coverage measures the
// placeholder. API Extractor checks run under test:contract.
export default mergeConfig(spurTestConfig({ coverageThreshold: 80 }), {
  test: {
    exclude: ['test/contract/**'],
    coverage: { include: ['index.js'] },
  },
});
