import { compileMapping, createQuickJsRuntime } from '@spur/script-runtime';
import { runMappingTests } from '@spur/script-runtime/test-bench';
import { describe, expect, it } from 'vitest';
import { graphToScript } from '../src/emit.ts';
import { scriptToGraph } from '../src/parse.ts';
import { ALL_SAMPLE_GRAMMARS, loadSample, SAMPLES } from './helpers.ts';

describe('WP-710 AC1 script to graph to script', () => {
  for (const name of SAMPLES) {
    const sample = loadSample(name);
    const graph = scriptToGraph(sample.source);
    const regenerated = graphToScript(graph);

    it(`WP-710 AC1 ${name}: the graph keeps the mapping's from and to`, () => {
      expect(graph.from).toEqual(sample.from);
      expect(graph.to).toEqual(sample.to);
    });

    it(`WP-710 AC1 ${name}: the regenerated script compiles with compileMapping`, async () => {
      const result = await compileMapping({ entry: { path: 'mapping.ts', source: regenerated } });
      expect(result.ok, JSON.stringify(result)).toBe(true);
    });

    it(`WP-710 AC1 Q-747 ${name}: the regenerated script passes the fixture's cases unchanged`, async () => {
      const report = await runMappingTests({
        mapping: { source: regenerated, from: sample.from, to: sample.to },
        cases: sample.cases,
        grammars: ALL_SAMPLE_GRAMMARS,
        runtime: createQuickJsRuntime(),
      });
      expect(report.compileErrors).toEqual([]);
      const failed = report.cases.filter((c) => !c.passed);
      expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
      expect(report.cases).toHaveLength(sample.cases.length);
    });

    it(`WP-710 AC1 ${name}: the graph is a fixed point of the round trip`, () => {
      expect(scriptToGraph(regenerated)).toEqual(graph);
      expect(graphToScript(scriptToGraph(regenerated))).toBe(regenerated);
    });
  }

  it('WP-710 AC1 the section 10 example becomes a graph with no code-only step', () => {
    const graph = scriptToGraph(loadSample('edifact-orders-to-json').source);
    expect(JSON.stringify(graph.body)).not.toContain('"kind":"code"');
  });

  it('WP-710 AC1 statements the editor cannot show stay as verbatim code steps', () => {
    const graph = scriptToGraph(loadSample('csv-orders-to-edifact').source);
    const text = JSON.stringify(graph.body);
    expect(text).toContain('"kind":"code","text":"segments += 2;"');
  });

  it('WP-710 AC1 statement comments survive as notes', () => {
    const source = loadSample('x12-demo-to-xml').source;
    const regenerated = graphToScript(scriptToGraph(source));
    expect(regenerated).toContain('// acme:Ref repeats (up to 5), so it takes a list.');
    expect(regenerated).toContain('// WP-207 sample: the invented X12 transaction set');
  });

  it('WP-710 AC1 a module that is not one defineMapping default export is rejected', () => {
    expect(() => scriptToGraph('export const x = 1;\n')).toThrow(/defineMapping/);
    expect(() =>
      scriptToGraph(
        "import { defineMapping } from '@spur/mapping-sdk';\nexport default defineMapping({ from: { editype: 'json', messageType: 'a' }, to: { editype: 'json', messageType: 'b' }, map: (i, c) => c.newDoc() });\n",
      ),
    ).toThrow(/map\(inn, ctx\)/);
  });
});
