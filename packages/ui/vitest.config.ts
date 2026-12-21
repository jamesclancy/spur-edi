import { defineConfig, mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

// Components are .tsx and need a DOM; the shared config covers only .ts in Node.
export default mergeConfig(
  spurTestConfig({ coverageThreshold: 80 }),
  defineConfig({
    test: {
      environment: 'happy-dom',
      include: ['test/**/*.test.tsx', 'test/**/*.test.ts'],
      env: { TZ: 'America/New_York' },
      coverage: { include: ['src/**/*.ts', 'src/**/*.tsx'] },
    },
  }),
);
