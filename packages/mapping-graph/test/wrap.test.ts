import { compileMapping, createQuickJsRuntime } from '@spur/script-runtime';
import { runMappingTests } from '@spur/script-runtime/test-bench';
import { afterAll, describe, expect, it } from 'vitest';
import {
  addWrite,
  buildValue,
  type EditResult,
  type Expr,
  isEditFailure,
  listSteps,
  type MappingGraph,
  orderUses,
  printMapping,
  printStep,
  stepAt,
  type WrapSpec,
  type WrapTarget,
  wrapInput,
  wrappedValue,
  wrapValue,
} from '../src/index.ts';
import { parseMapping } from '../src/parse.ts';
import {
  ALL_SAMPLE_GRAMMARS,
  closeSandbox,
  graphOf,
  loadSample,
  mapping,
  withoutSpans,
} from './helpers.ts';

// WP-923 deliverables 1 and 2 (REQ-WEB-023): a palette function wraps the value of an output field,
// one input of it (an edge), or a variable's value, inside the same step.

afterAll(closeSandbox);

const SECTION_10 = loadSample('edifact-orders-to-json');
const s10 = () => graphOf(SECTION_10.source);

function ok(result: EditResult): MappingGraph {
  if (isEditFailure(result)) throw new Error(`edit refused: ${result.reason}`);
  return result;
}
const refused = (result: EditResult | Expr | object): string => {
  if (!('kind' in result) || result.kind !== 'failure') throw new Error('not refused');
  return (result as { reason: string }).reason;
};
const one = (e: Expr) => printStep({ kind: 'effect', expr: e }).replace(/;$/, '');

async function compilesAndRunsCases(graph: MappingGraph): Promise<void> {
  const source = printMapping(graph);
  const compiled = await compileMapping({ entry: { path: 'mapping.ts', source } });
  expect(compiled.ok, JSON.stringify(compiled)).toBe(true);
  const again = parseMapping(source);
  if ('reason' in again) throw new Error(again.reason);
  expect(withoutSpans(again)).toEqual(withoutSpans(graph));
  const report = await runMappingTests({
    mapping: { source, from: SECTION_10.from, to: SECTION_10.to },
    cases: SECTION_10.cases,
    grammars: ALL_SAMPLE_GRAMMARS,
    runtime: createQuickJsRuntime(),
  });
  expect(report.compileErrors).toEqual([]);
  expect(report.cases).toHaveLength(SECTION_10.cases.length);
}

/** Every step but `at` prints the same, in the same order. */
function onlyStepChanged(before: MappingGraph, after: MappingGraph, at: readonly number[]) {
  const a = listSteps(before);
  const b = listSteps(after);
  expect(b.map((s) => s.at.join('.'))).toEqual(a.map((s) => s.at.join('.')));
  const key = at.join('.');
  for (const [i, s] of a.entries()) {
    const other = b[i] as (typeof b)[number];
    // A loop holding the target reprints with it; its other steps stay the same.
    if (s.at.join('.') === key || key.startsWith(`${s.at.join('.')}.`)) continue;
    expect(printStep(other.step)).toBe(printStep(s.step));
  }
}

const HEADER = [3];
const LINE = [4, 3];
const FNS: Record<Exclude<WrapSpec['fn'], 'counters.next'>, WrapSpec> = {
  'fmt.date': { fn: 'fmt.date', from: 'CCYYMMDD', to: 'ISO' },
  'fmt.decimal': { fn: 'fmt.decimal', places: 2 },
  'fmt.pad': { fn: 'fmt.pad', length: 10, char: '0' },
  'codes.lookup': { fn: 'codes.lookup', list: 'units' },
  'codes.reverse': { fn: 'codes.reverse', list: 'units', column: 'edi' },
  'codes.require': { fn: 'codes.require', list: 'units' },
  'state.get': { fn: 'state.get', ns: 'orders' },
};

describe('WP-923 AC1 every function kind wraps a mapping line of the section 10 example', () => {
  for (const [kind, fn] of Object.entries(FNS)) {
    it(`WP-923 AC1 REQ-WEB-023 ${kind} by an edge drop and by an output field drop compiles and the cases run`, async () => {
      // Edge drop: the edge from the DTM read into fmt.date of header · orderDate.
      const edge: WrapTarget = { at: HEADER, field: 'orderDate', source: [1] };
      const byEdge = ok(wrapValue(s10(), { ...edge, fn }));
      expect(printStep(stepAt(byEdge, HEADER) as never)).toContain(`ctx.${kind}(`);
      await compilesAndRunsCases(byEdge);
      // Output field drop: the whole value of lines/line · quantity, in the loop.
      const field: WrapTarget = { at: LINE, field: 'quantity' };
      const byField = ok(wrapValue(s10(), { ...field, fn }));
      expect(printStep(stepAt(byField, LINE) as never)).toContain(`quantity: ctx.${kind}(`);
      await compilesAndRunsCases(byField);
    });
  }

  it('WP-923 AC1 REQ-WEB-023 counters.next on an output field becomes its value through addWrite, compiles and the cases run', async () => {
    const g = s10();
    const value = buildValue(g, {
      scope: [4],
      value: { kind: 'call', fn: { fn: 'counters.next', key: 'lines', pad: 3 } },
    });
    if (isEditFailure(value as never)) throw new Error('no value');
    const to = { path: 'lines/line', field: 'lineNumber' };
    // It is mapped, so it is refused until replace or combine is chosen (WP-922's dialog).
    expect(refused(addWrite(g, { scope: [4], to, value: value as Expr, write: LINE }))).toMatch(
      /already mapped/,
    );
    const edited = ok(
      addWrite(g, { scope: [4], to, value: value as Expr, write: LINE, mode: 'replace' }),
    );
    expect(printStep(stepAt(edited, LINE) as never)).toContain(
      "lineNumber: ctx.counters.next('lines', {",
    );
    await compilesAndRunsCases(edited);
    // On an unmapped field it becomes the value straight away.
    const unmapped = { path: 'header', field: 'msgRef' };
    const added = ok(addWrite(g, { scope: [], to: unmapped, value: value as Expr, write: HEADER }));
    expect(printStep(stepAt(added, HEADER) as never)).toContain('msgRef: ctx.counters.next(');
  });

  it('WP-923 AC1 REQ-WEB-023 a variable binding is wrapped too (an edge into a variable node)', async () => {
    const g = s10();
    const edited = ok(wrapValue(g, { at: [1], fn: FNS['fmt.pad'] as WrapSpec }));
    expect(printStep(stepAt(edited, [1]) as never)).toBe(
      "const po = ctx.fmt.pad(inn.require('BGM', '1004'), 10, '0');",
    );
    await compilesAndRunsCases(edited);
  });
});

describe('WP-923 AC2 an edge drop wraps exactly its input, a field drop the whole value', () => {
  const g = () =>
    graphOf(
      mapping(`    const out = ctx.newDoc();
    const p = inn.value('BGM', '1004');
    out.set('header', { a: p ?? inn.value('BGM', '1225'), b: { c: \`x\${p}\` } });
    return out;`),
    );
  const date = FNS['fmt.date'] as WrapSpec;

  it('WP-923 AC2 REQ-WEB-023 the edge from the right operand wraps only it, text unchanged', () => {
    const before = g();
    const edited = ok(wrapValue(before, { at: [2], field: 'a', source: [1], fn: date }));
    const text = printStep(stepAt(edited, [2]) as never);
    expect(text).toContain("a: p ?? ctx.fmt.date(inn.value('BGM', '1225'), 'CCYYMMDD', 'ISO'),");
    onlyStepChanged(before, edited, [2]);
  });

  it('WP-923 AC2 REQ-WEB-023 a field drop wraps the whole value; the wrapped text stays inside the call', () => {
    const before = g();
    const whole = wrapInput(before, { at: [2], field: 'a', fn: 'fmt.pad' });
    if ('reason' in whole) throw new Error(whole.reason);
    const value = wrappedValue(before, { at: [2], field: 'a', fn: FNS['fmt.pad'] as WrapSpec });
    expect(one(value as Expr)).toContain(one(whole.wrapped));
    // A text parameter takes a value that may be missing with ?? '', as the step form does.
    expect(one(value as Expr)).toBe("ctx.fmt.pad((p ?? inn.value('BGM', '1225')) ?? '', 10, '0')");
  });

  it('WP-923 AC2 REQ-WEB-023 a composite field (b.c) and an input of a template', () => {
    const before = g();
    const edited = ok(wrapValue(before, { at: [2], field: 'b.c', source: [0], fn: date }));
    expect(printStep(stepAt(edited, [2]) as never)).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: printed mapping text
      "c: `x${ctx.fmt.date(p, 'CCYYMMDD', 'ISO')}`,",
    );
  });

  it('WP-923 AC2 REQ-WEB-023 a decimal read converts for fmt.decimal; numbers and records are refused', () => {
    const before = graphOf(
      mapping(`    const out = ctx.newDoc();
    const n = inn.count('SG25');
    const d = inn.decimal('MOA', 'C516.5004');
    const r = inn.one('BGM');
    return out;`),
    );
    const dec = wrappedValue(before, { at: [2], fn: FNS['fmt.decimal'] as WrapSpec });
    expect(one(dec as Expr)).toBe(
      "ctx.fmt.decimal(inn.decimal('MOA', 'C516.5004')?.toFixed() ?? null, 2)",
    );
    expect(refused(wrapInput(before, { at: [2], fn: 'fmt.pad' }))).toBe(
      'ctx.fmt.pad takes text, and that value is a decimal number',
    );
    expect(refused(wrapInput(before, { at: [1], fn: 'fmt.date' }))).toBe(
      'ctx.fmt.date takes text, and that value is a number',
    );
    expect(refused(wrapInput(before, { at: [3], fn: 'codes.lookup' }))).toBe(
      'ctx.codes.lookup takes text, and that value is a record',
    );
  });

  it("WP-923 AC2 a date or decimal format result may be missing, so a text input gets ?? ''", () => {
    const before = graphOf(
      mapping(`    const out = ctx.newDoc();
    const d = ctx.fmt.date(inn.value('DTM', 'C507.2380'), 'CCYYMMDD', 'ISO');
    const m = ctx.fmt.decimal(inn.value('MOA', 'C516.5004'), 2);
    return out;`),
    );
    expect(one(wrappedValue(before, { at: [1], fn: FNS['fmt.pad'] as WrapSpec }) as Expr)).toBe(
      "ctx.fmt.pad(ctx.fmt.date(inn.value('DTM', 'C507.2380'), 'CCYYMMDD', 'ISO') ?? '', 10, '0')",
    );
    expect(
      one(wrappedValue(before, { at: [2], fn: FNS['codes.lookup'] as WrapSpec }) as Expr),
    ).toBe("ctx.codes.lookup('units', ctx.fmt.decimal(inn.value('MOA', 'C516.5004'), 2) ?? '')");
    // fmt.date takes a value that may be missing as it is.
    expect(one(wrappedValue(before, { at: [2], fn: FNS['fmt.date'] as WrapSpec }) as Expr)).toBe(
      "ctx.fmt.date(ctx.fmt.decimal(inn.value('MOA', 'C516.5004'), 2), 'CCYYMMDD', 'ISO')",
    );
  });

  it('WP-923 AC2 refusals say why: no field, a composite, a bad edge, a return, settings', () => {
    const before = g();
    expect(refused(wrapInput(before, { at: [2], field: 'z', fn: 'fmt.date' }))).toBe(
      'Step 3 does not set z in its own fields',
    );
    expect(refused(wrapInput(before, { at: [2], field: 'b', fn: 'fmt.date' }))).toBe(
      'b holds other fields: drop the function on one of them',
    );
    expect(refused(wrapInput(before, { at: [2], field: 'a', source: [7], fn: 'fmt.date' }))).toBe(
      'That edge is not an input of step 3',
    );
    expect(refused(wrapInput(before, { at: [3], fn: 'fmt.date' }))).toBe(
      'Choose an output field of step 4, or a variable',
    );
    expect(refused(wrapInput(before, { at: [2], fn: 'fmt.date' }))).toBe(
      'Choose an output field of step 3, or a variable',
    );
    expect(refused(wrapInput(before, { at: [9], fn: 'fmt.date' }))).toBe('There is no step there');
    expect(refused(wrapValue(before, { at: [1], fn: { fn: 'fmt.decimal', places: 1.5 } }))).toMatch(
      /Places/,
    );
    expect(refused(wrapValue(before, { at: [1], fn: { fn: 'state.get', ns: 'a#b' } }))).toMatch(
      /# or @/,
    );
  });
});

describe('WP-923 AC4 ctx.counters.next is refused on an edge', () => {
  it('WP-923 AC4 REQ-WEB-023 counters.next takes no input: wrapInput and wrapValue refuse it with the reason', () => {
    const g = s10();
    const reason = 'ctx.counters.next takes no input: drop it on an output field';
    expect(refused(wrapInput(g, { at: HEADER, field: 'orderNumber', fn: 'counters.next' }))).toBe(
      reason,
    );
    expect(
      refused(
        wrapValue(g, { at: HEADER, field: 'orderNumber', fn: { fn: 'counters.next', key: 'k' } }),
      ),
    ).toBe(reason);
  });
});

describe('WP-923 AC3 only the target step changes; order-bound calls keep their order', () => {
  it('WP-923 AC3 REQ-SCR-007 a state.get wrapped into step 3 runs between the counters of steps 2 and 4', () => {
    const before = graphOf(
      mapping(`    const out = ctx.newDoc();
    ctx.counters.next('a');
    out.set('header', { x: inn.value('BGM', '1004'), y: ctx.counters.next('b') });
    ctx.counters.next('c');
    return out;`),
    );
    const after = ok(
      wrapValue(before, { at: [2], field: 'x', fn: { fn: 'state.get', ns: 'seen' } }),
    );
    onlyStepChanged(before, after, [2]);
    const uses = (g: MappingGraph) =>
      listSteps(g).flatMap(({ step, number }) =>
        orderUses(step, 'ctx').map((u) => `${number}:${u.kind}:${u.key}`),
      );
    expect(uses(after)).toEqual(['2:counter:a', '3:state:null', '3:counter:b', '4:counter:c']);
    expect(uses(before)).toEqual(uses(after).filter((u) => !u.includes('state')));
  });
});
