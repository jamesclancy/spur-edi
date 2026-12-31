import { mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// Section 17: 80% for the pack lookup in src/ (WP-826); the grammars themselves are data. The
// local pack checks run as `test:contract` (vitest.contract.config.ts).
export default mergeConfig(spurTestConfig({ coverageThreshold: 80 }), {
  test: { exclude: ['test/contract/**'] },
});
