import { mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// src/sandbox/worker.ts runs in each session's worker thread (WP-529), where V8 coverage from the
// test process cannot reach. Every sandbox and contract test drives it through the session.
export default mergeConfig(spurTestConfig({ coverageThreshold: 80 }), {
  test: { coverage: { exclude: ['src/sandbox/worker.ts'] } },
});
