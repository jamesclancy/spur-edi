import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * SPEC-Q-953: a WP-207 sample mapping, read in place and never changed. Resolved from the package
 * directory (vitest's working directory): happy-dom test files have no file: URL to resolve from.
 */
export const sampleMapping = (name: string): string =>
  readFileSync(
    resolve(process.cwd(), `../../packages/test-fixtures/mappings/samples/${name}/mapping.ts`),
    'utf8',
  );

/** The section 10 sample (the spike's graph). */
export const SECTION_10_SAMPLE = sampleMapping('edifact-orders-to-json');
