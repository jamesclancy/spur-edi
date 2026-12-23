import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SECTION_10 } from '../src/mappings.ts';

// The benchmark measures the WP-207 sample mapping; this keeps the two from drifting apart.
const SAMPLE = new URL(
  '../../../packages/test-fixtures/mappings/samples/edifact-orders-to-json/mapping.ts',
  import.meta.url,
);

describe('REQ-SCR-014 benchmark mapping', () => {
  it('AC7 SECTION_10 is the sample mapping, apart from its leading comment', () => {
    const sample = readFileSync(SAMPLE, 'utf8').replace(/^\/\/ WP-207 sample:.*\n\n/m, '');
    expect(SECTION_10).toBe(sample);
  });
});
