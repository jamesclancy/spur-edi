import type { MappingTestsSource } from '@spur/graphql';

/**
 * The API server's test bench until the real resolvers land in the WP-503 area (CR-027): no
 * download URLs, no produced output and no usage warnings; every case passes, as before.
 */
// SPEC-CR-027: interim values; the blob store and script runtime replace them.
export const interimMappingTestsSource: MappingTestsSource = {
  fileUrl: async () => null,
  run: async (mapping) => ({
    cases: mapping.testCases.map((testCase) => ({
      testCase,
      passed: true,
      diff: null,
      error: null,
      output: null,
    })),
    warnings: [],
  }),
};
