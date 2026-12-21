import { defineConfig, type ViteUserConfig } from 'vitest/config';

export interface SpurTestOptions {
  /**
   * Minimum line, branch, function and statement coverage in percent.
   * Section 17: 90 for edi-core and grammar, 80 elsewhere.
   */
  coverageThreshold?: number;
}

/** Shared Vitest settings for a workspace package; call it from the package's vitest.config.ts. */
export function spurTestConfig(options: SpurTestOptions = {}): ViteUserConfig {
  const threshold = options.coverageThreshold ?? 80;
  return defineConfig({
    test: {
      // Tests that start the TypeScript compiler or spawn pnpm take 2-3 s alone and pass 5 s on a
      // shared CI runner while turbo runs the Next.js production build beside them (WP-506).
      testTimeout: 20_000,
      include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
      exclude: ['**/node_modules/**', '**/dist/**', '**/fixtures/**', '**/lint-fixtures/**'],
      coverage: {
        enabled: true,
        provider: 'v8',
        include: ['src/**/*.ts'],
        exclude: ['src/**/*.test.ts', 'src/cli/**'],
        reporter: ['text-summary', 'json-summary', 'lcov'],
        thresholds: {
          lines: threshold,
          branches: threshold,
          functions: threshold,
          statements: threshold,
        },
      },
    },
  });
}
