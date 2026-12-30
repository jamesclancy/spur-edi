// WP-834 the canvas's function, guard, action and code nodes (REQ-WEB-015): the WP-207 samples
// open with the spike's step and code-node counts (AC5), partly representable constructs show in
// their common form and as code otherwise (AC2), code nodes know their line (AC3), order-bound
// calls are marked (deliverable 3), and the "Add a step" form builds library edits (AC1).
import {
  isEditFailure,
  isParseFailure,
  type MappingGraph,
  MOVES_OFF,
  printMapping,
} from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { describe, expect, it } from 'vitest';
import { graphToCanvas, stepLines } from '../src/lib/mappings/canvas';
import {
  formFields,
  positionOptions,
  STEP_CHOICES,
  type StepChoice,
  stepEdit,
  valueOptions,
} from '../src/lib/mappings/canvas-forms';
import { sampleMapping } from './fixtures/section-10-sample';

const graphOf = (source: string): MappingGraph => {
  const g = parseMapping(source);
  if (isParseFailure(g)) throw new Error(g.reason);
  return g;
};
const wrap = (body: string) => `import { defineMapping } from '@spur/mapping-sdk';
import { helper } from '@lib/helpers';
export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
${body}
  },
});
`;

describe('WP-834 AC5 the WP-207 samples open with the spike counts', () => {
  // docs/spikes/visual-mapping.md, "1. Round trip": steps, code-only steps and code-only
  // expressions; each code-only step or expression is one code node.
  const SPIKE: Array<[string, number, number]> = [
    ['edifact-orders-to-json', 10, 0],
    ['orders-skip-and-fail', 10, 0],
    ['csv-orders-to-edifact', 24, 1],
    ['x12-demo-to-xml', 13, 2],
  ];
  for (const [name, steps, codes] of SPIKE) {
    it(`WP-834 AC5 REQ-WEB-015 ${name}: ${steps} steps and ${codes} code nodes`, () => {
      const canvas = graphToCanvas(graphOf(sampleMapping(name)));
      expect(canvas.steps).toHaveLength(steps);
      expect(canvas.nodes.filter((n) => n.kind === 'code')).toHaveLength(codes);
    });
  }

  it('WP-834 AC3 a code node shows its first lines and the line of its step in the printed script', () => {
    for (const name of ['csv-orders-to-edifact', 'x12-demo-to-xml']) {
      const graph = graphOf(sampleMapping(name));
      const printed = printMapping(graph).split('\n');
      for (const n of graphToCanvas(graph).nodes.filter((x) => x.kind === 'code')) {
        expect(n.code?.lines.length).toBeLessThanOrEqual(3);
        expect(printed[(n.code?.line as number) - 1], n.label).toContain(n.code?.lines[0]);
      }
    }
    const csv = graphToCanvas(graphOf(sampleMapping('csv-orders-to-edifact')));
    expect(csv.nodes.find((n) => n.kind === 'code')?.label).toBe('segments += 2;');
    expect(csv.steps.filter((s) => s.codeLine !== undefined).map((s) => s.text)).toEqual([
      'segments += 2;',
    ]);
  });

  it('WP-834 stepLines matches the printed line of every step, notes and nested loops included', () => {
    const graph = graphOf(
      wrap(
        "    // note\n    // two\n    const a = 1;\n    for (const s of inn.all('SG25')) {\n      ctx.log.info('x');\n      for (const t of s.all('LIN')) {\n        ctx.log.warn(\"y\");\n      }\n    }\n    return;",
      ),
    );
    const printed = printMapping(graph).split('\n');
    const lines = stepLines(graph);
    expect([...lines.values()].map((l) => printed[l - 1]?.trim())).toEqual([
      'const a = 1;',
      "for (const s of inn.all('SG25')) {",
      "ctx.log.info('x');",
      "for (const t of s.all('LIN')) {",
      // WP-831: the printer keeps a literal as written.
      'ctx.log.warn("y");',
      'return;',
    ]);
  });
});

describe('WP-834 AC2 partly representable constructs open as nodes or as code, as the table says', () => {
  const graph = graphOf(
    wrap(
      [
        '    const out = ctx.newDoc();',
        "    const a = ctx.state.get('ns', 'k');",
        "    const b = ctx.state.get<string>('ns', 'k');",
        "    ctx.state.set('ns', 'k', 'v');",
        "    ctx.state.delete('ns', 'k');",
        "    const d = inn.decimal('QTY', '6060');",
        "    const h = helper(inn.value('BGM', '1004'));",
        '    let n = 0;',
        '    n += 1;',
        "    for (const sg of inn.all('SG25')) {",
        '      const kind = sg.rec;',
        "      const line = out.add('LIN');",
        "      line.set('1082', sg.rec);",
        "      sg.set('x', '1');",
        "      if (sg.rec === 'X') continue;",
        "      if (sg.rec === 'Y') { ctx.log.info('y'); continue; }",
        '    }',
        "    out.remove('LIN');",
        '    ctx.emit(out);',
        '    ctx.chain(out);',
        '    [out].forEach((x) => ctx.emit(x));',
        '    return n > 0 ? out : [];',
      ].join('\n'),
    ),
  );
  const canvas = graphToCanvas(graph);
  const kinds = canvas.nodes.map((n) => `${n.step} ${n.kind} ${n.label}`);

  it('WP-834 AC2 REQ-WEB-015 common forms are nodes, the rest code nodes', () => {
    expect(kinds).toEqual([
      '1 variable out',
      '2 variable a',
      '2 function state.get',
      '3 variable b',
      "3 code ctx.state.get<string>('ns', 'k')",
      '4 action state.set',
      '5 action state.delete',
      '6 variable d',
      '6 read QTY · 6060',
      '7 variable h',
      '7 function helper',
      '7 read BGM · 1004',
      '8 variable n',
      '9 code n += 1;',
      '10 loop for each SG25',
      '11 variable kind',
      '11 read SG25 · rec',
      '12 variable line',
      '13 target LIN · 1082',
      '13 read SG25 · rec',
      "14 code sg.set('x', '1');",
      '15 guard skip item',
      '15 read SG25 · rec',
      "16 code if (sg.rec === 'Y') { ctx.log.info('y'); continue; }",
      '17 action out.remove',
      '18 action emit',
      '19 action chain',
      '20 action .forEach',
      '20 code (x) => ctx.emit(x)',
      '21 code return n > 0 ? out : [];',
    ]);
  });

  it('WP-834 deliverable 3 order-bound calls are marked on their nodes and step rows', () => {
    const order = (label: string) => canvas.nodes.find((n) => n.label === label)?.order;
    expect(order('state.get')).toBe('state ns k');
    expect(order('state.set')).toBe('state ns k');
    expect(order('emit')).toBe('emit');
    expect(order('(x) => ctx.emit(x)')).toBe('emit');
    expect(order('helper')).toBeUndefined();
    const csv = graphToCanvas(graphOf(sampleMapping('csv-orders-to-edifact')));
    expect(csv.nodes.find((n) => n.label === 'counters.next')).toMatchObject({
      step: 5,
      order: 'counter orders-msgref',
    });
    expect(csv.steps.find((s) => s.number === 5)?.order).toBe('counter orders-msgref');
  });

  it('WP-834 deliverable 3 a sample with code turns every move off, with a reason; canvas-only samples keep moves', () => {
    for (const name of ['csv-orders-to-edifact', 'x12-demo-to-xml']) {
      const c = graphToCanvas(graphOf(sampleMapping(name)));
      expect(c.movesOff, name).toBe(MOVES_OFF);
      expect(c.steps.filter((s) => s.up || s.down)).toEqual([]);
    }
    // This table's script has code steps too.
    expect(canvas.movesOff).toBe(MOVES_OFF);
    for (const name of ['edifact-orders-to-json', 'orders-skip-and-fail']) {
      const c = graphToCanvas(graphOf(sampleMapping(name)));
      expect(c.movesOff, name).toBeUndefined();
      expect(c.steps.some((s) => s.up || s.down)).toBe(true);
    }
  });
});

describe('WP-834 AC1 the Add a step form builds each node through the library', () => {
  const graph = graphOf(sampleMapping('edifact-orders-to-json'));
  const canvas = graphToCanvas(graph);
  const added = (
    choice: StepChoice,
    values: Record<string, string>,
    scope: number[] = [],
    before?: number,
  ) => {
    const result = stepEdit(graph, canvas, undefined, {
      choice,
      scope,
      ...(before === undefined ? {} : { before }),
      values,
    });
    if (isEditFailure(result)) throw new Error(result.reason);
    return printMapping(result);
  };
  const po = 'var:po';
  const CASES: Array<[StepChoice, Record<string, string>, string, number[]?]> = [
    [
      'fmt.date',
      { name: 'd', value: 'in:BGM · 1004', from: 'CCYYMMDD', to: 'ISO' },
      "const d = ctx.fmt.date(inn.value('BGM', '1004'), 'CCYYMMDD', 'ISO');",
    ],
    ['fmt.decimal', { name: 'd', value: po, places: '2' }, 'const d = ctx.fmt.decimal(po, 2);'],
    [
      'fmt.pad',
      { name: 'd', value: po, length: '8', char: '0', side: 'left' },
      "const d = ctx.fmt.pad(po ?? '', 8, '0');",
    ],
    [
      'codes.lookup',
      { name: 'd', list: 'units', key: po, column: 'x12' },
      "const d = ctx.codes.lookup('units', po ?? '', 'x12');",
    ],
    [
      'codes.reverse',
      { name: 'd', list: 'units', key: 'text', keyText: 'PCE' },
      "const d = ctx.codes.reverse('units', 'PCE');",
    ],
    [
      'codes.require',
      { name: 'd', list: 'units', key: 'ctx:route.code', column: '' },
      "const d = ctx.codes.require('units', ctx.route.code);",
    ],
    [
      'counters.next',
      { name: 'd', key: 'msgref', pad: '6', reset: 'never' },
      "const d = ctx.counters.next('msgref', {",
    ],
    [
      'state.get',
      { name: 'd', ns: 'orders', key: po },
      "const d = ctx.state.get('orders', po ?? '');",
    ],
    ['setBusinessRef', { value: po }, "ctx.setBusinessRef(po ?? '');"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: mapping source text
    ['log.info', { message: 'order {po}' }, 'ctx.log.info(`order ${po}`);'],
    ['log.warn', { message: 'careful' }, "ctx.log.warn('careful');"],
    [
      'state.set',
      { ns: 'orders', key: 'ctx:partners.from.code', value: po, ttl: '60' },
      "ctx.state.set('orders', ctx.partners.from.code, po, {",
    ],
    [
      'state.delete',
      { ns: 'orders', key: 'ctx:partners.from.code' },
      "ctx.state.delete('orders', ctx.partners.from.code);",
    ],
    ['emit', { doc: 'out', businessRef: po, filenameHint: 'a.json' }, 'ctx.emit(out, {'],
    [
      'skip',
      { value: 'in:BGM · 1004', test: 'equals', compare: 'X', reason: 'r' },
      "if (inn.value('BGM', '1004') === 'X') {\n      return ctx.skip('r');",
    ],
    [
      'fail',
      { value: po, test: 'missing', code: 'NO_PO', message: 'm' },
      "if (!po) {\n      return ctx.fail('NO_PO', 'm');",
    ],
    ['next', { value: 'var:lin', test: 'missing' }, 'if (!lin) {\n        continue;', [4]],
  ];
  for (const [choice, values, line, scope] of CASES) {
    it(`WP-834 AC1 REQ-WEB-015 ${choice} from the form prints ${line.split('\n')[0]}`, () => {
      expect(added(choice, values, scope, scope ? 2 : 3)).toContain(line);
    });
  }

  it('WP-834 every choice has fields; values are validated before the library sees them', () => {
    expect(STEP_CHOICES.every((c) => formFields(c.id, { graph, canvas }, []).length > 0)).toBe(
      true,
    );
    const lists = [{ code: 'units', name: 'Units', columns: ['x12', 'edi'] }];
    const columns = formFields('codes.lookup', { graph, canvas }, lists, 'units').find(
      (f) => f.name === 'column',
    );
    expect(columns?.options?.map((o) => o.value)).toEqual(['', 'x12', 'edi']);
    const refusals: Array<[StepChoice, unknown]> = [
      ['fmt.decimal', { name: 'd', value: po, places: '1.5' }],
      ['fmt.decimal', { name: 'd', value: po, places: '' }],
      ['fmt.date', { name: 'd', value: 'in:NOPE · 1', from: 'ISO', to: 'ISO' }],
      ['fmt.date', { name: 'd', value: 'ctx:process.env', from: 'ISO', to: 'ISO' }],
      ['log.info', { message: '{process}' }],
      ['skip', { value: po, test: 'eval', reason: 'r' }],
      ['emit', { doc: 'po' }],
      ['log.info', 'not an object'],
      ['log.info', { message: 1 }],
    ];
    for (const [choice, values] of refusals) {
      const r = stepEdit(graph, canvas, undefined, { choice, scope: [], values });
      expect(isEditFailure(r), `${choice} ${JSON.stringify(values)}`).toBe(true);
    }
    expect(valueOptions(graph, canvas).map((o) => o.value)).toContain('var:po');
    expect(positionOptions(canvas, [4]).map((o) => o.label)).toEqual([
      'At the end',
      "Before step 6: const lin = sg.one('LIN');",
      "Before step 7: const qty = sg.one('QTY[C186.6063=21]');",
      'Before step 8: if (!lin || !qty) { …',
      "Before step 9: out.add('lines').add('line', { …",
    ]);
  });
});
