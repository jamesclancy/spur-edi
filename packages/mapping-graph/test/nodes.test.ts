import { compileMapping } from '@spur/script-runtime';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import {
  type ActionSpec,
  addAction,
  addBinding,
  addGuard,
  addLoop,
  addVariable,
  addWrite,
  buildValue,
  CONTEXT_VALUES,
  type Condition,
  type ContextValue,
  canMoveStep,
  type EditResult,
  type FunctionSpec,
  type GuardStop,
  isEditFailure,
  listSteps,
  type MappingGraph,
  MOVES_OFF,
  moveStep,
  movesOff,
  orderLabel,
  printMapping,
  printStep,
  type Step,
  type StepPath,
  stepsIn,
  type ValueSpec,
} from '../src/index.ts';
import { parseMapping } from '../src/parse.ts';
import {
  behaviour,
  closeSandbox,
  graphOf,
  loadSample,
  mapping,
  readRepoFile,
  SAMPLES,
  scopeErrors,
  withoutSpans,
} from './helpers.ts';

// WP-834: function, action and guard nodes. Every edit is pure, returns a new graph or a refusal
// with a reason, puts its step exactly where it was asked, and never splices user text as code.

afterAll(closeSandbox);

function ok(result: EditResult): MappingGraph {
  if (isEditFailure(result)) throw new Error(`edit refused: ${result.reason}`);
  return result;
}
const refused = (result: EditResult): string => {
  if (!isEditFailure(result)) throw new Error('the edit was not refused');
  return result.reason;
};
async function compiles(graph: MappingGraph): Promise<void> {
  const source = printMapping(graph);
  const result = await compileMapping({ entry: { path: 'mapping.ts', source } });
  expect(result.ok, JSON.stringify(result)).toBe(true);
}
function roundTrips(graph: MappingGraph): void {
  const again = parseMapping(printMapping(graph));
  if ('reason' in again) throw new Error(`the printed script does not parse: ${again.reason}`);
  expect(withoutSpans(again)).toEqual(withoutSpans(graph));
}
/** Only the targeted place changed: one new step at `index` of `scope`, everything else equal. */
function onlyInserted(before: MappingGraph, after: MappingGraph, scope: StepPath, index: number) {
  const out = withoutSpans(after);
  let body = out.body;
  for (const i of scope) body = (body[i] as Extract<Step, { kind: 'loop' }>).body;
  body.splice(index, 1);
  expect(out).toEqual(withoutSpans(before));
}

const s10 = () => graphOf(loadSample('edifact-orders-to-json').source);
const csv = () => graphOf(loadSample('csv-orders-to-edifact').source);
const LIT = { kind: 'lit' as const, value: 'x' };
const T = (text: string): ValueSpec => ({ kind: 'text', text });
const V = (name: string): ValueSpec => ({ kind: 'variable', name });
const C = (name: ContextValue): ValueSpec => ({ kind: 'context', name });
const F = (path: string, field: string, required?: true): ValueSpec =>
  required ? { kind: 'field', path, field, required } : { kind: 'field', path, field };
const call = (fn: FunctionSpec): ValueSpec => ({ kind: 'call', fn });
type Edit = (g: MappingGraph) => EditResult;
const at = (before?: number) => (before === undefined ? {} : { before });
const bind =
  (name: string, value: ValueSpec, scope: StepPath = [], before?: number): Edit =>
  (g) =>
    addBinding(g, { scope, name, value, ...at(before) });
const act =
  (action: ActionSpec, scope: StepPath = [], before?: number): Edit =>
  (g) =>
    addAction(g, { scope, action, ...at(before) });
const guard =
  (when: Condition, stop: GuardStop, scope: StepPath = []): Edit =>
  (g) =>
    addGuard(g, { scope, when: [when], stop });
/** A write of a built value to a field of section 10's header (joins the header write). */
const write =
  (field: string, value: ValueSpec): Edit =>
  (g) => {
    const v = buildValue(g, { scope: [], value });
    if (isEditFailure(v)) return v;
    return addWrite(g, { scope: [], to: { path: 'header', field }, value: v });
  };
/** Joins a field into the csv sample's relative write `sg.add('LIN', {...})` in its loop. */
const joinCsvLin: Edit = () => {
  const g = csv();
  const found = listSteps(g).find((s) => printStep(s.step).startsWith("sg.add('LIN'"));
  const where = found?.at ?? [];
  const to = { path: 'SG25/LIN', field: '1229' };
  return addWrite(g, { scope: where.slice(0, -1), to, value: LIT, write: where });
};
const skip = (reason: string): GuardStop => ({ stop: 'skip', reason });

// ---- AC1 ----

/** The module root (SPEC-Q-1026): the canvas itself, never added on it. */
const ROOT = ['defineMapping', 'from / to', 'MessageTypes'];
/**
 * One row per "representable" construct of the coverage table, plus the goal's partly
 * representable ones; the third element is the text the edit adds when it is not the construct's
 * own name. SPEC-Q-1026: the root rows check that the root prints and compiles.
 */
const CONSTRUCTS: Array<[string, Edit, string?]> = [
  ['defineMapping', (g) => g, 'export default defineMapping({'],
  ['from / to', (g) => g, "from: { editype: 'edifact', messageType: 'ORDERS_D96A' },"],
  ['MessageTypes', (g) => g, "inn.require('BGM', '1004')"],
  ['Doc.editype', write('kind', C('editype'))],
  ['Doc.messageType', write('type', C('messageType'))],
  ['Doc.one', (g) => addVariable(g, { scope: [], name: 'buyer', from: { path: 'SG2/NAD' } })],
  ['Doc.all', (g) => addLoop(g, { scope: [], item: 'party', path: 'SG2/NAD' })],
  ['Doc.count', bind('lines', { kind: 'count', path: 'SG25' })],
  ['Doc.value', bind('due', F('DTM[C507.2005=2]', 'C507.2380'))],
  ['Doc.require', bind('fn', F('BGM', '1225', true))],
  ['Doc.add', (g) => addWrite(g, { scope: [4], to: { path: 'notes', field: 'x' }, value: LIT })],
  ['Doc.set', (g) => addWrite(g, { scope: [], to: { path: 'trailer', field: 'n' }, value: LIT })],
  ['DocNode.get', bind('no', F('SG25/LIN', '1082'), [4])],
  ['DocNode.one', (g) => addVariable(g, { scope: [4], name: 'pri', from: { path: 'SG25/PRI' } })],
  ['DocNode.all', (g) => addLoop(g, { scope: [4], item: 'pia', path: 'SG25/PIA' })],
  ['DocNode.add', joinCsvLin, "'1229': 'x',"],
  ['ctx.route', write('route', C('route.code'))],
  ['ctx.partners', write('seller', C('partners.to.code'))],
  ['ctx.envelope', write('ref', C('envelope.controlRef')), "ctx.envelope.controlRef ?? ''"],
  ['ctx.newDoc', bind('copy', { kind: 'newDoc' })],
  ['ctx.setBusinessRef', act({ action: 'setBusinessRef', value: F('RFF', 'C506.1154') })],
  ['ctx.codes.lookup', bind('u', call({ fn: 'codes.lookup', list: 'u', key: V('po') }))],
  ['ctx.codes.reverse', bind('u', call({ fn: 'codes.reverse', list: 'u', key: C('now') }))],
  ['ctx.codes.require', bind('u', call({ fn: 'codes.require', list: 'u', key: T('k') }))],
  ['ctx.counters.next', bind('ref', call({ fn: 'counters.next', key: 'k', pad: 6 }))],
  ['ctx.log.info', act({ action: 'log.info', message: 'order {po} read' })],
  ['ctx.log.warn', act({ action: 'log.warn', message: 'no price' }, [4])],
  ['ctx.now', write('received', C('now')), 'ctx.now()'],
  ['ctx.fmt.date', bind('d', call({ fn: 'fmt.date', value: V('po'), from: 'YYMMDD', to: 'ISO' }))],
  ['ctx.fmt.decimal', bind('d', call({ fn: 'fmt.decimal', value: V('po'), places: 3 }))],
  ['ctx.fmt.pad', bind('d', call({ fn: 'fmt.pad', value: V('po'), length: 9, side: 'right' }))],
  ['ctx.skip', guard({ test: 'equals', value: F('BGM', '1225'), text: '1' }, skip('{po}'))],
  [
    'ctx.fail',
    guard({ test: 'missing', value: V('lin') }, { stop: 'fail', code: 'C', message: 'm' }, [4]),
  ],
  ['for…of', (g) => addLoop(g, { scope: [], item: 'g', path: 'SG2' }), 'for (const g of'],
  ['ctx.state.get', bind('last', call({ fn: 'state.get', ns: 'orders', key: V('po') }))],
  ['ctx.state.set', act({ action: 'state.set', ns: 'o', key: V('po'), value: V('po') })],
  ['ctx.state.delete', act({ action: 'state.delete', ns: 'orders', key: T('k') })],
  ['ctx.emit', act({ action: 'emit', doc: 'out', businessRef: V('po'), filenameHint: 'po' })],
];

describe('WP-834 AC1 every representable construct can be added and prints a line that compiles', () => {
  it('WP-834 AC1 the table covers every representable row of the spike coverage table', () => {
    const report = readRepoFile('docs/spikes/visual-mapping.md');
    const section = report.slice(report.indexOf('## 2. Construct coverage'));
    const table = section.slice(0, section.indexOf('\n## ', 1));
    const rows = [...table.matchAll(/^\| `([^`]+)` \| representable \|/gm)].map((m) => m[1]);
    expect(rows.length).toBeGreaterThan(30);
    expect(rows.filter((r) => !CONSTRUCTS.some(([c]) => c === r))).toEqual([]);
  });

  for (const [construct, edit, text] of CONSTRUCTS) {
    it(`WP-834 AC1 REQ-WEB-015 ${construct}`, async () => {
      const before = construct === 'DocNode.add' ? csv() : s10();
      const after = ok(edit(s10()));
      // `.count(` for Doc.count, the construct's name for ctx.*, else the row's own text.
      const added =
        text ?? (construct.startsWith('Doc') ? `.${construct.split('.')[1]}` : construct);
      const count = (g: MappingGraph) => printMapping(g).split(added).length - 1;
      expect(count(after), printMapping(after)).toBeGreaterThan(
        ROOT.includes(construct) ? 0 : count(before),
      );
      roundTrips(after);
      await compiles(after);
    });
  }

  it('WP-834 a value that may be null falls back to an empty string where text is needed', () => {
    const printed = (e: Edit) => printMapping(ok(e(s10())));
    const lookup = bind('u', call({ fn: 'codes.lookup', list: 'u', key: F('RFF', '1154') }));
    expect(printed(lookup)).toContain("ctx.codes.lookup('u', inn.value('RFF', '1154') ?? '');");
    const pad = bind('p', call({ fn: 'fmt.pad', value: V('po'), length: 9, char: '0' }));
    expect(printed(pad)).toContain("const p = ctx.fmt.pad(po ?? '', 9, '0');");
    const req = bind('p', call({ fn: 'fmt.pad', value: F('BGM', '1225', true), length: 1 }));
    expect(printed(req)).toContain("const p = ctx.fmt.pad(inn.require('BGM', '1225'), 1);");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: mapping source text
    expect(printed(act({ action: 'log.info', message: 'po {po}' }))).toContain('`po ${po}`');
    expect(printed(act({ action: 'setBusinessRef', value: V('po') }))).toContain("(po ?? '')");
  });
});

// ---- user text is only ever text ----

/** Texts that would break out of a literal, a comment or a template if spliced as code. */
const PROBES = [
  '}',
  '*/',
  '/*',
  '`',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a probe, not a template
  '${po}',
  '${',
  '\\',
  '\\`',
  '(',
  '[[',
  '{',
  ')',
  ']',
  "'",
  '"',
  '\n',
  '\r\n',
  '\u2028',
  '\ud800',
  '\udc00x',
  '\u{1f600}',
  '</script>',
  "'); ctx.fail('X', 'y'); ('",
  '`); ctx.fail(`X`, `y`); (`',
  '{{po}',
];
/** A lone surrogate leaves the sandbox as U+FFFD (one or more), as any string does. */
const wellFormed = (t: string) => t.toWellFormed().replace(/\uFFFD+/g, '\uFFFD');
/** What a template's text becomes: `{po}` is the variable, `{{` a literal `{`. */
const cooked = (text: string, po: string) =>
  text.replace(/\{\{|\{po\}/g, (m) => (m === '{{' ? '{' : po));

describe('WP-834 Q-770 REQ-SCR-007 user text never becomes code', () => {
  const base = () =>
    graphOf(mapping("    const po = 'P1';\n    const out = ctx.newDoc();\n    return out;"));

  it('WP-834 probes in log templates, skip reasons, literals and names print as text and run as text', async () => {
    let g = base();
    const expected: string[] = [];
    for (const probe of PROBES) {
      for (const message of [`a${probe}b`, `{po}${probe}`]) {
        g = ok(act({ action: 'log.info', message })(g));
        expected.push(cooked(message, 'P1'));
      }
      const ns = probe.replace(/[#@]/g, '') || 'x';
      g = ok(act({ action: 'state.set', ns: `n${ns}`, key: T(`k${probe}`), value: T(probe) })(g));
    }
    // One printed step per edit, each parsed back to the step built: nothing leaked out.
    roundTrips(g);
    expect(listSteps(g)).toHaveLength(3 + PROBES.length * 3);
    const result = await behaviour(printMapping(g));
    if (!result.compiled) throw new Error('does not compile');
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(result.logs.map((l) => wellFormed(l.message))).toEqual(expected.map(wellFormed));
    expect(result.sideEffects.state).toHaveLength(PROBES.length);
  });

  it('WP-834 a skip reason and a fail message with probes stop the run with exactly that text', async () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a probe, not a template
    for (const probe of ['`}${po}*/', "')\n})//"]) {
      for (const stop of [
        { stop: 'skip', reason: `r${probe}{po}` },
        { stop: 'fail', code: `C${probe}`, message: `m${probe}{po}` },
      ] as GuardStop[]) {
        const g = ok(guard({ test: 'present', value: V('po') }, stop)(base()));
        roundTrips(g);
        const result = await behaviour(printMapping(g));
        const outcome = (result as { outcome: Record<string, string> }).outcome;
        if (stop.stop === 'skip') expect(outcome.reason).toBe(cooked(stop.reason, 'P1'));
        else if (stop.stop === 'fail') {
          expect([outcome.tenantCode, outcome.message]).toEqual([
            stop.code,
            cooked(stop.message, 'P1'),
          ]);
        }
      }
    }
  });

  it('WP-834 a lone surrogate is escaped, so the saved (UTF-8) script keeps it', async () => {
    for (const text of ['a\ud800b', '\udc00', 'x\ud83d']) {
      const g = ok(act({ action: 'log.info', message: `{po}${text}` })(base()));
      const printed = printMapping(g);
      expect(printed.isWellFormed()).toBe(true);
      const saved = new TextDecoder().decode(new TextEncoder().encode(printed));
      expect(saved).toBe(printed);
      expect(withoutSpans(graphOf(saved))).toEqual(withoutSpans(g));
    }
  });

  it('WP-834 a template names only visible variables; free code is never accepted', () => {
    const log = (message: string, before?: number) =>
      act({ action: 'log.info', message }, [], before)(base());
    expect(refused(log('{nope}'))).toMatch(/nope/);
    expect(refused(log('{po}', 0))).toMatch(/po/);
    // `{ctx}` and `{inn}` are the parameters, not variables; `{po.x}` is not a placeholder.
    expect(refused(log('{ctx}'))).toMatch(/ctx/);
    expect(printMapping(ok(log('{po.x}')))).toContain("ctx.log.info('{po.x}');");
    // A variable must be one the scope sees: `sg` is the loop's item, not visible at top level.
    expect(refused(bind('x', V('sg'))(s10()))).toMatch(/sg/);
  });
});

// ---- AC4 and order-bound actions ----

describe('WP-834 AC4 REQ-SCR-007 order-bound steps print in the order the canvas shows', () => {
  const counter = (key: string): ValueSpec => call({ fn: 'counters.next', key });

  it('WP-834 AC4 REQ-SCR-007 a counter call added before an existing one takes the first number', async () => {
    const before = graphOf(
      mapping(
        "    const out = ctx.newDoc();\n    const first = ctx.counters.next('msgref');\n    out.set('header', { a: first });\n    return out;",
      ),
    );
    const after = ok(bind('early', counter('msgref'), [], 1)(before));
    onlyInserted(before, after, [], 1);
    const numbers = listSteps(after).map((s) => `${s.number} ${printStep(s.step).split(' =')[0]}`);
    expect(numbers.slice(1, 3)).toEqual(['2 const early', '3 const first']);
    const printed = printMapping(after);
    expect(printed.indexOf('const early')).toBeLessThan(printed.indexOf('const first'));
    const result = await behaviour(printed);
    if (!result.compiled) throw new Error('does not compile');
    expect(result.sideEffects.counters.map((c) => [c.callIndex, String(c.value)])).toEqual([
      [0, '1'],
      [1, '2'],
    ]);
    expect(JSON.parse(JSON.stringify(result.outputs))[0].tree.c[0].f).toEqual({ a: '2' });
    // The two calls never swap silently; calls of another key may move past them.
    expect(canMoveStep(after, [2], 1)).toBe(false);
    expect(refused(moveStep(after, [1], 2))).toMatch(/counter calls with the same key/);
    const other = ok(bind('inv', counter('invoices'), [], 3)(after));
    expect(canMoveStep(other, [3], 2)).toBe(true);
    expect(orderLabel(after.body[1] as Step, 'ctx')).toBe('counter msgref');
  });

  it('WP-834 state reads and writes of one key, setBusinessRef and emit never swap silently', () => {
    const g = graphOf(
      mapping(
        [
          '    const out = ctx.newDoc();',
          "    const last = ctx.state.get('ns', 'k');",
          "    ctx.state.set('ns', 'k', 'v');",
          "    ctx.state.set('ns', 'other', 'v');",
          "    ctx.state.get('ns', 'other2');",
          "    ctx.setBusinessRef('A');",
          "    ctx.log.info('x');",
          '    ctx.emit(out);',
          '    return out;',
        ].join('\n'),
      ),
    );
    expect(canMoveStep(g, [1], 2)).toBe(false);
    expect(canMoveStep(g, [2], 3)).toBe(true);
    expect(canMoveStep(g, [3], 4)).toBe(true);
    expect(canMoveStep(g, [5], 6)).toBe(true);
    expect(refused(moveStep(g, [7], 5))).toMatch(/Q-770/);
    // Code handed the whole context may do anything: a script with it allows no move at all.
    const handed = {
      ...g,
      body: [...g.body.slice(0, 8), { kind: 'code', text: 'segments(ctx);' }, ...g.body.slice(8)],
    } as MappingGraph;
    expect(movesOff(handed)).toBe(MOVES_OFF);
    expect(canMoveStep(handed, [2], 3)).toBe(false);
    // An emit may fail (the document limit), and a failed run keeps its log: they never swap.
    expect(canMoveStep(g, [6], 7)).toBe(false);
    expect(canMoveStep(g, [5], 7)).toBe(false);
    // The x12 sample reads the state (code: `get<string>`) before it writes the same namespace.
    const x12 = graphOf(loadSample('x12-demo-to-xml').source);
    expect(canMoveStep(x12, [3], 4)).toBe(false);
    // A loop holding a counter call does not cross another call of that counter.
    const loops = graphOf(
      mapping(
        "    const a = ctx.counters.next('k');\n    for (const sg of inn.all('SG25')) {\n      ctx.counters.next('k');\n    }\n    return;",
      ),
    );
    expect(canMoveStep(loops, [1], 0)).toBe(false);
  });
});

// ---- refusals ----

describe('WP-834 refusals say why and change nothing', () => {
  it('WP-834 positions, scopes, names and values are checked', () => {
    const g = s10();
    const snapshot = JSON.stringify(g);
    const pad = (v: ValueSpec, length: number, char?: string) =>
      call({ fn: 'fmt.pad', value: v, length, ...(char ? { char } : {}) });
    const when: Condition = { test: 'missing', value: T('x') };
    const reasons = [
      bind('po', T('x')),
      bind('for', T('x')),
      bind('v', T('x'), [], 6),
      bind('v', T('x'), [], -1),
      bind('v', T('x'), [9]),
      bind('v', V('po'), [], 1),
      bind('v', F('SG25/LIN', '1082', true), [4]),
      bind('v', call({ fn: 'fmt.decimal', value: T('x'), places: 1.5 })),
      bind('v', pad(T('x'), 3, 'ab')),
      bind('v', pad({ kind: 'count', path: 'SG25' }, 3)),
      bind('v', call({ fn: 'counters.next', key: 'a#b' })),
      bind('v', call({ fn: 'counters.next', key: 'k', pad: 65 })),
      bind('v', call({ fn: 'state.get', ns: 'x'.repeat(513), key: T('x') })),
      bind('v', call({ fn: 'codes.lookup', list: '', key: T('x') })),
      bind('v', C('process' as never)),
      act({ action: 'emit', doc: 'po' }),
      act({ action: 'state.set', ns: 'n', key: T('x'), value: T('x'), ttlSeconds: 0 }),
      act({ action: 'eval', code: '1' } as unknown as ActionSpec),
      (x: MappingGraph) => addGuard(x, { scope: [], when: [], stop: skip('r') }),
      guard({ test: 'equals', value: T('x') }, skip('r')),
      guard(when, { stop: 'next' }),
      guard(when, { stop: 'fail', code: '', message: 'm' }),
    ].map((e) => refused(e(g)));
    expect(reasons.every((r) => r.length > 10)).toBe(true);
    expect(JSON.stringify(g)).toBe(snapshot);
  });

  it('WP-834 AC3 no operation edits a code step: a write cannot target one', () => {
    const g = csv();
    const code = listSteps(g).find((s) => s.step.kind === 'code') as { at: StepPath };
    const to = { path: 'SG25', field: 'x' };
    const r = addWrite(g, { scope: code.at.slice(0, -1), to, value: LIT, write: code.at });
    expect(refused(r)).toMatch(/not a write/);
  });
});

// ---- properties ----

// SPUR_PROPERTY_RUNS sets the case count (default 60), as in edit.test.ts.
const runs = (() => {
  const n = Number.parseInt(process.env.SPUR_PROPERTY_RUNS ?? '', 10);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, 1_000) : 60;
})();

const INPUTS = [
  F('BGM', '1004'),
  F('DTM[C507.2005=137]', 'C507.2380', true),
  F('SG25/LIN', '1082'),
  F('SG25/QTY[C186.6063=21]', 'C186.6060', true),
  F('ORDER/HDR', 'orderNumber'),
  F('ORDER/LIN', 'item', true),
];
/** Names in the samples (visible or not, bound or not) and new ones. */
const NAMES = ['po', 'out', 'sg', 'lin', 'hdr', 'ref', 'buyer', 'order', 'previous', 'v', '$n'];
const textArb = fc.oneof(fc.constantFrom(...PROBES), fc.string({ unit: 'binary', maxLength: 8 }));
const nameArb = fc.constantFrom(...NAMES);
const templateArb = fc
  .array(
    fc.oneof(
      textArb,
      nameArb.map((n) => `{${n}}`),
    ),
    { maxLength: 4 },
  )
  .map((p) => p.join(''));
const keyArb = fc.oneof(fc.constantFrom('k', 'orders-msgref', 'a#b', ''), textArb);
const baseValue: fc.Arbitrary<ValueSpec> = fc.oneof(
  fc.constantFrom(...INPUTS, { kind: 'count', path: 'SG25' }, { kind: 'newDoc' }),
  textArb.map(T),
  nameArb.map(V),
  fc.constantFrom(...CONTEXT_VALUES).map(C),
);
const codesArb = fc.constantFrom('codes.lookup', 'codes.reverse', 'codes.require' as const);
const valueArb: fc.Arbitrary<ValueSpec> = fc.oneof(
  baseValue,
  fc
    .tuple(baseValue, fc.constantFrom('CCYYMMDD', ''))
    .map(([value, from]) => call({ fn: 'fmt.date', value, from, to: 'ISO' })),
  fc
    .tuple(baseValue, fc.integer({ min: -1, max: 4 }))
    .map(([value, places]) => call({ fn: 'fmt.decimal', value, places })),
  fc
    .tuple(baseValue, fc.nat(12), fc.constantFrom(undefined, '0', 'ab'))
    .map(([v, n, char]) =>
      call({ fn: 'fmt.pad', value: v, length: n, side: 'right', ...(char ? { char } : {}) }),
    ),
  fc
    .tuple(codesArb, baseValue)
    .map(([f, key]) => call({ fn: f as 'codes.lookup', list: 'u', key })),
  fc
    .tuple(keyArb, fc.constantFrom(0, 6, 70))
    .map(([key, pad]) => call({ fn: 'counters.next', key, pad })),
  fc.tuple(keyArb, baseValue).map(([ns, key]) => call({ fn: 'state.get', ns, key })),
);
const actionArb: fc.Arbitrary<ActionSpec> = fc.oneof(
  valueArb.map((value) => ({ action: 'setBusinessRef' as const, value })),
  templateArb.map((message) => ({ action: 'log.warn' as const, message })),
  fc.tuple(keyArb, baseValue, valueArb).map(([ns, key, value]) => ({
    action: 'state.set' as const,
    ns,
    key,
    value,
  })),
  fc.tuple(keyArb, baseValue).map(([ns, key]) => ({ action: 'state.delete' as const, ns, key })),
  fc.tuple(nameArb, valueArb).map(([doc, businessRef]) => ({
    action: 'emit' as const,
    doc,
    businessRef,
  })),
);
const tests = ['missing', 'present', 'equals', 'differs'] as const;
const guardArb = fc.tuple(fc.constantFrom(...tests), valueArb, textArb, templateArb, fc.nat(2));
const STOPS = (m: string): GuardStop[] => [
  skip(m),
  { stop: 'fail', code: m === '' ? '' : 'NO_BUYER', message: m },
  { stop: 'next' },
];

/** An edit at a place, so the test can check that only that place changed. */
type NodeOp = (g: MappingGraph) => { result: EditResult; scope: StepPath; index: number };
const placed = (op: fc.Arbitrary<(scope: StepPath, before?: number) => Edit>) =>
  fc.tuple(fc.nat(), fc.option(fc.nat(), { nil: undefined }), op).map(
    ([s, b, make]): NodeOp =>
      (g) => {
        const loops = listSteps(g).filter((x) => x.step.kind === 'loop');
        const scopes = [[], ...loops.map((x) => x.at)];
        const scope = scopes[s % scopes.length] as StepPath;
        const body = stepsIn(g, scope) as readonly Step[];
        const end = ['return', 'continue'].includes(body.at(-1)?.kind ?? '')
          ? body.length - 1
          : body.length;
        const before = b === undefined ? undefined : b % (end + 1);
        return { result: make(scope, before)(g), scope, index: before ?? end };
      },
  );
const bindingOp = placed(
  fc.tuple(fc.constantFrom(...NAMES, 'fresh'), valueArb).map(
    ([name, value]) =>
      (scope: StepPath, before?: number) =>
        bind(name, value, scope, before),
  ),
);
const actionOp = placed(
  actionArb.map((action) => (scope: StepPath, before?: number) => act(action, scope, before)),
);
const guardOp = placed(
  guardArb.map(
    ([test, value, text, message, stop]) =>
      (scope: StepPath, before?: number) =>
      (g: MappingGraph) =>
        addGuard(g, {
          scope,
          when: [{ test, value, text }],
          stop: STOPS(message)[stop] as GuardStop,
          ...at(before),
        }),
  ),
);

// Each case also makes one edit that is valid by construction and one refused by construction,
// at a random place, so both counts below hold on every run (review round 4: the floors used to
// depend on how many random edits happened to apply).
const BGM = F('BGM', '1004');
const fixedOps: Array<[fc.Arbitrary<NodeOp>, fc.Arbitrary<NodeOp>]> = [
  [
    placed(fc.constant((scope: StepPath, before?: number) => bind('fresh0', BGM, scope, before))),
    placed(fc.constant((scope: StepPath, before?: number) => bind('for', BGM, scope, before))),
  ],
  [
    placed(
      fc.constant((scope: StepPath, before?: number) =>
        act({ action: 'log.warn', message: 'ok' }, scope, before),
      ),
    ),
    placed(
      fc.constant((scope: StepPath, before?: number) =>
        act({ action: 'log.warn', message: '{nope}' }, scope, before),
      ),
    ),
  ],
  (['stop', '{nope}'] as const).map(
    (message) =>
      placed(
        fc.constant(
          (scope: StepPath, before?: number) => (g: MappingGraph) =>
            addGuard(g, {
              scope,
              when: [{ test: 'missing', value: BGM, text: '' }],
              stop: skip(message),
              ...at(before),
            }),
        ),
      ) as fc.Arbitrary<NodeOp>,
  ) as [fc.Arbitrary<NodeOp>, fc.Arbitrary<NodeOp>],
];

const sample = fc.constantFrom(...SAMPLES).map((name) => graphOf(loadSample(name).source));
const tally = { applied: 0, refused: 0 };

async function nodeEditsKeepTheScriptValid(base: MappingGraph, ops: NodeOp[]): Promise<void> {
  let graph = base;
  for (const op of ops) {
    const before = JSON.stringify(graph);
    const { result, scope, index } = op(graph);
    expect(JSON.stringify(graph), 'an edit never changes its input').toBe(before);
    if (isEditFailure(result)) {
      expect(result.reason.length).toBeGreaterThan(0);
      tally.refused += 1;
      continue;
    }
    tally.applied += 1;
    onlyInserted(graph, result, scope, index);
    graph = result;
    expect(scopeErrors(graph, base), printMapping(graph)).toEqual([]);
    roundTrips(graph);
    await compiles(graph);
  }
}

describe('WP-834 every new edit operation is property-tested', () => {
  const cases: Array<[string, fc.Arbitrary<NodeOp>, [fc.Arbitrary<NodeOp>, fc.Arbitrary<NodeOp>]]> =
    [
      [
        'add function or value',
        bindingOp,
        fixedOps[0] as [fc.Arbitrary<NodeOp>, fc.Arbitrary<NodeOp>],
      ],
      ['add action', actionOp, fixedOps[1] as [fc.Arbitrary<NodeOp>, fc.Arbitrary<NodeOp>]],
      ['add guard', guardOp, fixedOps[2] as [fc.Arbitrary<NodeOp>, fc.Arbitrary<NodeOp>]],
    ];
  for (const [name, op, [valid, refused]] of cases) {
    it(`WP-834 REQ-WEB-015 ${name}: only the targeted place changes; it compiles, round-trips and keeps names declared before use (${runs} cases)`, async () => {
      Object.assign(tally, { applied: 0, refused: 0 });
      const ops = fc
        .tuple(valid, refused, fc.array(op, { maxLength: 3 }), fc.boolean())
        .map(([v, r, more, first]) => (first ? [v, r, ...more] : [...more, v, r]));
      await fc.assert(fc.asyncProperty(sample, ops, nodeEditsKeepTheScriptValid), {
        numRuns: runs,
      });
      expect(tally.applied).toBeGreaterThanOrEqual(runs);
      expect(tally.refused).toBeGreaterThanOrEqual(runs);
    }, 120_000);
  }

  it(`WP-834 a log template runs as exactly its text in the sandbox (${Math.ceil(runs / 3)} cases)`, async () => {
    const base = graphOf(
      mapping("    const po = 'P1';\n    const out = ctx.newDoc();\n    return out;"),
    );
    await fc.assert(
      fc.asyncProperty(
        // The script runtime cuts a log line at U+0000 (a runtime follow-up), so no NUL here.
        fc
          .array(fc.oneof(textArb, fc.constant('{po}')), { maxLength: 5 })
          .map((p) => p.join('').replaceAll('\0', '')),
        async (message) => {
          const g = ok(addAction(base, { scope: [], action: { action: 'log.warn', message } }));
          onlyInserted(base, g, [], 2);
          roundTrips(g);
          const result = await behaviour(printMapping(g));
          if (!result.compiled) throw new Error('does not compile');
          expect(result.logs.map((l) => wellFormed(l.message))).toEqual([
            wellFormed(cooked(message, 'P1')),
          ]);
        },
      ),
      { numRuns: Math.ceil(runs / 3) },
    );
  }, 120_000);
});

describe('WP-834 deliverable 3 what is order-bound', () => {
  it('WP-834 calls on ctx are not ctx handed on whole; the section 10 sample has one order-bound step', () => {
    const g = s10();
    expect(listSteps(g).map((s) => orderLabel(s.step, 'ctx'))).toEqual([
      null,
      null,
      'businessRef',
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(orderLabel({ kind: 'code', text: 'helper(ctx);' }, 'ctx')).toBe(
      'counter (any), state (any), businessRef, emit, chain',
    );
    expect(orderLabel({ kind: 'code', text: 'ctx.log.info(x);' }, 'ctx')).toBeNull();
  });
});
