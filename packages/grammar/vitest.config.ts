import { mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// Section 17: grammar needs 90% lines and branches. Contract checks run under test:contract.
export default mergeConfig(spurTestConfig({ coverageThreshold: 90 }), {
  test: {
    exclude: ['test/contract/**'],
    // Generated Ajv code; test/precompiled-validator.test.ts checks it against runtime Ajv.
    coverage: { exclude: ['src/generated/**'] },
  },
});
