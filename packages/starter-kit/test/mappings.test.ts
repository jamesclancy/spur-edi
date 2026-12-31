import { type GrammarSource, grammarSource } from '@spur/grammar';
import { createQuickJsRuntime } from '@spur/script-runtime';
import { type MappingTestReport, runMappingTests } from '@spur/script-runtime/test-bench';
import { describe, expect, it } from 'vitest';
import { type KitMapping, kitGrammars, kitMappings } from '../src/index.ts';

// WP-909 AC5 (REQ-SCR-011): every kit mapping's test cases pass with the test bench library,
// against the kit's own grammars, as the console's test bench runs them after the import.

const grammars: GrammarSource = grammarSource(kitGrammars());

function benchReport(m: KitMapping): Promise<MappingTestReport> {
  return runMappingTests({
    mapping: {
      source: m.source,
      from: m.from as Parameters<typeof runMappingTests>[0]['mapping']['from'],
      to: m.to as Parameters<typeof runMappingTests>[0]['mapping']['to'],
    },
    cases: m.cases.map((c) => ({ id: c.name, ...c })),
    grammars,
    runtime: createQuickJsRuntime(),
  });
}

describe('WP-909 AC5 REQ-SCR-011 the kit mappings pass their test cases', () => {
  const mappings = kitMappings();

  it('WP-909 AC5 every kit mapping but the one to X12 has a test case with an expected output', () => {
    expect(mappings.map((m) => m.code)).toEqual([
      'KIT-CSV-TO-JSON',
      'KIT-FIXED-TO-CSV',
      'KIT-JSON-TO-X12',
      'KIT-JSON-TO-XML',
      'KIT-X12-SOUTH-TO-JSON',
      'KIT-X12-TO-JSON',
    ]);
    // SPEC-Q-1182: the test bench compares a mapping's ST..SE output with the whole interchange
    // the X12 grammar describes, so no case of KIT-JSON-TO-X12 can pass; the int test covers it.
    for (const m of mappings) {
      if (m.code === 'KIT-JSON-TO-X12') expect(m.cases, m.code).toEqual([]);
      else expect(m.cases.length, m.code).toBeGreaterThan(0);
    }
  });

  for (const m of mappings) {
    it(`WP-909 AC5 REQ-SCR-011 ${m.code}: every case passes with no usage error`, async () => {
      const report = await benchReport(m);
      expect(report.compileErrors).toEqual([]);
      const failed = report.cases.filter((c) => !c.passed);
      expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
      expect(report.passed).toBe(m.cases.length);
      expect(report.warnings.filter((w) => w.severity === 'error')).toEqual([]);
    });
  }
});
