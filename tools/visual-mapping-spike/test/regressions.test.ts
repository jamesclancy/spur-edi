import { createQuickJsRuntime } from '@spur/script-runtime';
import {
  type MappingTestReport,
  type MessageRef,
  runMappingTests,
} from '@spur/script-runtime/test-bench';
import { describe, expect, it } from 'vitest';
import { graphToScript } from '../src/emit.ts';
import { scriptToGraph } from '../src/parse.ts';
import { ALL_SAMPLE_GRAMMARS, readRepoFile } from './helpers.ts';

// Review round 1 of WP-710: shapes the WP-207 samples do not contain. Each mapping runs as written
// and as printed from its graph, on the same ORDERS input (two lines, LIN 1 and 2); the outputs and
// errors must match, and the printed text must be a fixed point.

const ORDERS: MessageRef = { editype: 'edifact', messageType: 'ORDERS_D96A' };
const ACME: MessageRef = { editype: 'json', messageType: 'acme_order_v1' };
const INPUT = new TextEncoder().encode(
  readRepoFile('packages/test-fixtures/edifact/orders-default/input.edi'),
);

const mapping = (body: string): string => `import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
${body}
    return out;
  },
});
`;

async function run(source: string): Promise<MappingTestReport> {
  return runMappingTests({
    mapping: { source, from: ORDERS, to: ACME },
    cases: [{ id: 'orders', name: 'orders', input: INPUT, expected: null, ctxFixture: {} }],
    grammars: ALL_SAMPLE_GRAMMARS,
    runtime: createQuickJsRuntime(),
  });
}

/** Runs a `map` body as written and as printed from its graph; returns the printed text. */
async function sameBehaviour(body: string): Promise<string> {
  const source = mapping(body);
  const printed = graphToScript(scriptToGraph(source));
  const [before, after] = [await run(source), await run(printed)];
  expect(after.compileErrors).toEqual(before.compileErrors);
  const outcome = (r: MappingTestReport) =>
    r.cases.map((c) => ({ output: c.output, error: c.error?.code, message: c.error?.message }));
  expect(outcome(after)).toEqual(outcome(before));
  expect(graphToScript(scriptToGraph(printed))).toBe(printed);
  expect(scriptToGraph(printed)).toEqual(scriptToGraph(source));
  return printed;
}

describe('WP-710 AC1 the round trip keeps behaviour on shapes outside the samples', () => {
  it('WP-710 AC1 an optional property chain used as a call target stays one chain', async () => {
    const printed = await sameBehaviour(`    const missing = inn.one('NOPE');
    const name = missing?.rec.trim();
    out.set('header', { orderNumber: name ?? 'none' });`);
    expect(printed).toContain('missing?.rec.trim()');
  });

  it('WP-710 AC1 parentheses that end an optional chain are kept', async () => {
    const printed = await sameBehaviour(`    const missing = inn.one('NOPE');
    out.set('header', { orderNumber: (missing?.rec).trim() });`);
    expect(printed).toContain('(missing?.rec).trim()');
  });

  it('WP-710 AC1 a parenthesised comma expression stays one argument', async () => {
    const printed = await sameBehaviour(
      `    out.set('header', { orderNumber: String((1, 2)), orderDate: [(3, 4)].join() });`,
    );
    expect(printed).toContain('String((1, 2))');
    expect(printed).toContain('[(3, 4)]');
  });

  it('WP-710 AC1 a number literal call target keeps its parentheses', async () => {
    const printed = await sameBehaviour(`    out.set('header', { orderNumber: (1).toFixed(2) });`);
    expect(printed).toContain('(1).toFixed(2)');
  });

  it('WP-710 AC1 operators keep their grouping', async () => {
    const printed = await sameBehaviour(`    const a = inn.value('BGM', '1004');
    const b = !a || !(a === 'x' && (a ?? '') === '');
    const c = (a ?? '') + ('-' + String(b));
    out.set('header', { orderNumber: c, orderDate: (typeof a) + (a ? 'y' : 'n') });`);
    expect(printed).toContain('!a || !');
  });

  it('WP-710 AC1 a continue guard skips the loop item', async () => {
    const source = `    for (const sg of inn.all('SG25')) {
      if (sg.one('LIN')?.get('1082') === '1') continue;
      out.add('lines').add('line', { lineNumber: sg.one('LIN')?.get('1082') });
    }`;
    const printed = await sameBehaviour(source);
    expect(printed).toMatch(/if \(sg\.one\('LIN'\)\?\.get\('1082'\) === '1'\) \{\n\s+continue;\n/);
    const report = await run(printed);
    expect(JSON.stringify(report.cases[0]?.output)).toContain('"lineNumber":"2"');
    expect(JSON.stringify(report.cases[0]?.output)).not.toContain('"lineNumber":"1"');
  });
});
