import { mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// Section 17: 80% lines and branches for the importer's own code (WP-111 AC8). The contract
// check runs as `test:contract` (vitest.contract.config.ts).
export default mergeConfig(spurTestConfig({ coverageThreshold: 80 }), {
  test: { exclude: ['test/contract/**'] },
});
