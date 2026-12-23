import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createQuickJsRuntime } from '../../src/index.ts';
import { type MappingTestReport, runMappingTests } from '../../src/test-bench/index.ts';
import { ALL_SAMPLE_GRAMMARS, loadFolder, mappingFolder } from './helpers.ts';

// WP-207: the sample mappings (packages/test-fixtures/mappings/samples/), each a `spur mapping
// test` folder, run through the test bench library (Gate G2 "Sample mappings pass", REQ-SCR-011),
// twice, with byte-identical outputs (REQ-SCR-009). apps/cli runs `spur mapping test` on each.

const SAMPLES = readdirSync(mappingFolder('samples')).sort();

async function runSample(name: string): Promise<MappingTestReport> {
  const folder = loadFolder(`samples/${name}`);
  return runMappingTests({
    mapping: folder.mapping,
    cases: folder.cases,
    grammars: ALL_SAMPLE_GRAMMARS,
    runtime: createQuickJsRuntime(),
  });
}

describe('WP-207 sample mappings', () => {
  it('Gate G2 AC5 the four samples named in WP-207 are present', () => {
    expect(SAMPLES).toEqual([
      'csv-orders-to-edifact',
      'edifact-orders-to-json',
      'orders-skip-and-fail',
      'x12-demo-to-xml',
    ]);
  });

  for (const name of SAMPLES) {
    it(`REQ-SCR-011 AC5 AC6 ${name}: every case passes, twice, with byte-identical outputs`, async () => {
      const first = await runSample(name);
      const diagnostics = first.cases.filter((c) => !c.passed);
      expect(diagnostics, JSON.stringify(diagnostics, null, 2)).toEqual([]);
      expect(first.compileErrors).toEqual([]);
      expect(first.passed).toBeGreaterThanOrEqual(2);
      // REQ-SCR-009: the same cases again, in a new session, give the same bytes.
      const second = await runSample(name);
      expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    });
  }
});
