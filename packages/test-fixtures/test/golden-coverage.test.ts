import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GOLDEN_FILES, listGoldenCases } from '../src/index.ts';

// WP-112 AC1 (section 17 G1): each of the six v1 editypes with grammars (Q-030) has at least
// twelve golden cases through the full pipeline, at least three of them invalid with an expected
// issues file.
describe('WP-112 golden suite coverage', () => {
  for (const editype of ['edifact', 'x12', 'xml', 'json', 'csv', 'fixed']) {
    it(`AC1 section-17 G1 ${editype} has at least twelve cases, three or more invalid`, () => {
      const cases = listGoldenCases(editype);
      const invalid = cases.filter((c) => existsSync(join(c.dir, GOLDEN_FILES.issues)));
      expect(cases.length).toBeGreaterThanOrEqual(12);
      expect(invalid.length).toBeGreaterThanOrEqual(3);
    });
  }
});
