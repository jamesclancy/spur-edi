import { compileMapping, createQuickJsRuntime } from '@spur/script-runtime';
import { runMappingTests } from '@spur/script-runtime/test-bench';
import { afterAll, describe, expect, it } from 'vitest';
import { printMapping } from '../src/index.ts';
import {
  ALL_SAMPLE_GRAMMARS,
  closeSandbox,
  graphOf,
  loadSample,
  mapping,
  roundTrip,
  SAMPLES,
  sameBehaviour,
  withoutSpans,
} from './helpers.ts';

afterAll(closeSandbox);

describe('WP-830 AC1 the WP-207 samples survive script to graph to script', () => {
  for (const name of SAMPLES) {
    const sample = loadSample(name);
    const graph = graphOf(sample.source);
    const printed = printMapping(graph);

    it(`WP-830 AC1 ${name}: the graph keeps the mapping's from and to`, () => {
      expect(graph.from).toEqual(sample.from);
      expect(graph.to).toEqual(sample.to);
    });

    it(`WP-830 AC1 ${name}: the printed script compiles`, async () => {
      const result = await compileMapping({ entry: { path: 'mapping.ts', source: printed } });
      expect(result.ok, JSON.stringify(result)).toBe(true);
    });

    it(`WP-830 AC1 REQ-WEB-015 ${name}: the printed script passes every case of its folder`, async () => {
      const report = await runMappingTests({
        mapping: { source: printed, from: sample.from, to: sample.to },
        cases: sample.cases,
        grammars: ALL_SAMPLE_GRAMMARS,
        runtime: createQuickJsRuntime(),
      });
      expect(report.compileErrors).toEqual([]);
      const failed = report.cases.filter((c) => !c.passed);
      expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
      expect(report.cases).toHaveLength(sample.cases.length);
    });

    it(`WP-830 AC1 ${name}: print-parse-print is a fixed point`, () => {
      expect(roundTrip(sample.source)).toBe(printed);
      expect(withoutSpans(graphOf(printed))).toEqual(withoutSpans(graph));
    });
  }

  it('WP-830 AC1 the section 10 example has no code-only step', () => {
    const graph = graphOf(loadSample('edifact-orders-to-json').source);
    expect(JSON.stringify(graph.body)).not.toContain('"kind":"code"');
  });

  it('WP-830 AC1 statement comments survive as notes', () => {
    const printed = printMapping(graphOf(loadSample('x12-demo-to-xml').source));
    expect(printed).toContain('// acme:Ref repeats (up to 5), so it takes a list.');
    expect(printed).toContain('// WP-207 sample: the invented X12 transaction set');
  });
});

describe('WP-830 AC5 statement order is kept', () => {
  it('WP-830 AC5 setBusinessRef, counter calls and state reads after writes keep their places', async () => {
    const source = mapping(`    const out = ctx.newDoc();
    const first = ctx.counters.next('seq');
    ctx.setBusinessRef('early');
    ctx.state.set('ns', 'k', 'one');
    const read1 = ctx.state.get('ns', 'k');
    const second = ctx.counters.next('seq');
    ctx.state.set('ns', 'k', 'two');
    ctx.setBusinessRef(\`late-\${first}\`);
    const read2 = ctx.state.get('ns', 'k');
    ctx.log.info('order', { first, second, read1, read2 });
    out.set('header', { orderNumber: \`\${first}/\${second}/\${read1}/\${read2}\` });
    return out;`);
    const graph = graphOf(source);
    expect(graph.body.map((s) => s.kind)).toEqual([
      'bind',
      'bind',
      'effect',
      'effect',
      'bind',
      'bind',
      'effect',
      'effect',
      'bind',
      'effect',
      'effect',
      'return',
    ]);
    const printed = await sameBehaviour(source);
    const at = (text: string) => printed.indexOf(text);
    expect(at("ctx.setBusinessRef('early')")).toBeLessThan(at("ctx.state.set('ns', 'k', 'one')"));
    expect(at("const read1 = ctx.state.get('ns', 'k')")).toBeLessThan(
      at("ctx.state.set('ns', 'k', 'two')"),
    );
    expect(at('const first')).toBeLessThan(at('const second'));
  });

  it('WP-830 AC5 a guard before a write keeps its place in a loop', async () => {
    await sameBehaviour(
      mapping(`    const out = ctx.newDoc();
    for (const sg of [inn.one('BGM'), null, inn.one('BGM')]) {
      out.add('lines');
      if (!sg) continue;
      out.add('lines').add('line', { lineNumber: sg.get('1004') });
    }
    return out;`),
    );
  });
});

describe('WP-830 AC1 the spike regression shapes keep behaviour', () => {
  // [name, statements, the values written out, text the printed script keeps]
  const shapes: Array<[string, string, string, string]> = [
    [
      'an optional property chain used as a call target stays one chain',
      "const missing = inn.one('NOPE');\n    const name = missing?.rec.trim();",
      "[name ?? 'none']",
      'missing?.rec.trim()',
    ],
    [
      'parentheses that end an optional chain are kept',
      "const missing = inn.one('NOPE');",
      '[(missing?.rec).trim()]',
      '(missing?.rec).trim()',
    ],
    [
      'a parenthesised comma expression stays one argument',
      '',
      '[String((1, 2)), [(3, 4)].join()]',
      'String((1, 2))',
    ],
    [
      'a number literal call target keeps its parentheses',
      '',
      '[(1).toFixed(2)]',
      '(1).toFixed(2)',
    ],
    [
      'operators keep their grouping',
      "const a = inn.value('BGM', '1004');\n    const b = !a || !(a === 'x' && (a ?? '') === '');",
      "[(a ?? '') + ('-' + String(b)), (typeof a) + (a ? 'y' : 'n')]",
      '!a || !',
    ],
  ];
  for (const [name, statements, values, expected] of shapes) {
    it(`WP-830 AC1 ${name}`, async () => {
      const printed = await sameBehaviour(
        mapping(`    const out = ctx.newDoc();
    ${statements}
    out.set('header', { orderNumber: JSON.stringify(${values}) });
    return out;`),
      );
      expect(printed).toContain(expected);
    });
  }
});
