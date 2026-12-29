import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * SPEC-Q-953: the WP-207 section 10 sample (the spike's graph), read in place and never changed.
 * Resolved from the package directory (vitest's working directory): happy-dom test files have no
 * file: URL to resolve from.
 */
export const SECTION_10_SAMPLE = readFileSync(
  resolve(
    process.cwd(),
    '../../packages/test-fixtures/mappings/samples/edifact-orders-to-json/mapping.ts',
  ),
  'utf8',
);
