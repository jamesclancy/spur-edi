import { mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// No source code yet, only sample grammars and their tests, so there is nothing to cover.
export default mergeConfig(spurTestConfig(), { test: { coverage: { enabled: false } } });
