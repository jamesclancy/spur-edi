import { mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// No source code, only grammars and their tests, so there is nothing to cover. The pack's
// checksum and regeneration check runs as `test:contract` (vitest.contract.config.ts).
export default mergeConfig(spurTestConfig(), {
  test: { coverage: { enabled: false }, exclude: ['test/contract/**'] },
});
