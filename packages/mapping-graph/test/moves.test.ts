import type { ScriptInput } from '@spur/ports';
import { scriptInput } from '@spur/ports/contract';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import {
  addAction,
  addGuard,
  addWrite,
  canMoveStep,
  type EditResult,
  isEditFailure,
  listSteps,
  type MappingGraph,
  MOVES_OFF,
  moveStep,
  movesOff,
  printMapping,
  type Step,
  type StepPath,
  stepsIn,
} from '../src/index.ts';
import { behaviour, closeSandbox, graphOf, mapping } from './helpers.ts';

// WP-834 deliverable 3 (review round 1): a move never changes what a run does. Every allowed move
// is run in the QuickJS sandbox on several inputs before and after, and every refused move in the
// table is forced, to show the refusal is needed.

afterAll(closeSandbox);

function ok(result: EditResult): MappingGraph {
  if (isEditFailure(result)) throw new Error(`edit refused: ${result.reason}`);
  return result;
}

type Fields = Record<string, string | Record<string, string>>;
const node = (rec: string, f: Fields = {}, c?: unknown[]) => ({ rec, f, ...(c ? { c } : {}) });
const input = (bgm: Fields, rest: unknown[]): ScriptInput =>
  scriptInput({
    document: {
      editype: 'edifact',
      messageType: 'ORDERS_D96A',
      tree: { rec: 'ROOT', f: {}, c: [node('BGM', bgm), ...rest] } as never,
    },
  });
const DTM = (date: string) => node('DTM', { C507: { '2005': '137', '2380': date } });
const SG25 = (x: string, qty: boolean) =>
  node('SG25', { x }, qty ? [node('QTY', { '6063': '21' })] : []);
/** Inputs that take each guard both ways, fail each require and date, and loop 0 to 2 times. */
const INPUTS = [
  input({ '1004': 'PO-1', '1225': '9' }, [DTM('20240102'), SG25('X1', true), SG25('X2', false)]),
  input({ '1004': 'PO-2', '1225': '1' }, [SG25('X3', false)]),
  input({ '1004': 'PO-1' }, [DTM('2024')]),
  input({ '1004': 'PO-3', '1225': '2' }, [DTM('20240102'), SG25('X4', true)]),
  input({ '1004': 'PO-1' }, []),
];

type Effects = {
  sideEffects?: {
    counters: Array<{ key: string }>;
    state: Array<{ namespace: string; key: string }>;
  };
};
/**
 * Calls of different counter keys or state keys are independent: the runtime lists them in call
 * order, so they are compared per key (in call order within a key).
 */
function perKey(result: Effects): unknown {
  if (!result.sideEffects) return result;
  const { counters, state } = result.sideEffects;
  const sorted = <T>(items: T[], key: (t: T) => string) =>
    items
      .map((t, i) => [key(t), i, t] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]))
      .map((x) => x[2]);
  return {
    ...result,
    sideEffects: {
      counters: sorted(counters, (c) => c.key),
      state: sorted(state, (x) => JSON.stringify([x.namespace, x.key])),
    },
  };
}

/** What the script does on every input. */
async function runs(graph: MappingGraph): Promise<unknown[]> {
  const source = printMapping(graph);
  const results: unknown[] = [];
  for (const i of INPUTS) results.push(perKey((await behaviour(source, i)) as Effects));
  expect((results[0] as { compiled: boolean }).compiled, source).toBe(true);
  return results;
}

/** The move made without any check, to show what a refused move would do. */
function forced(graph: MappingGraph, at: StepPath, to: number): MappingGraph {
  const copy = structuredClone(graph);
  let body = copy.body;
  for (const i of at.slice(0, -1)) body = (body[i] as Extract<Step, { kind: 'loop' }>).body;
  const [moved] = body.splice(at.at(-1) as number, 1);
  body.splice(to, 0, moved as Step);
  return copy;
}

const DOCS = ['    const e1 = ctx.newDoc();', '    const e2 = ctx.newDoc();'];
const FILL = ["    e1.set('h', { x: '1' });", "    e2.set('h', { x: '2' });"];
const SKIP = "    if (inn.value('BGM', '1225') === '1') return ctx.skip('s');";
const FAIL = "    if (!inn.one('DTM')) return ctx.fail('E1', 'm');";
const EARLY = "    if (inn.value('BGM', '1004') === 'PO-2') return out;";
const DATE = "ctx.fmt.date(inn.value('DTM', 'C507.2380') ?? '', 'CCYYMMDD', 'ISO')";
const LOOP = (inner: string[]) => [
  "    for (const sg of inn.all('SG25')) {",
  "      if (!sg.one('QTY')) continue;",
  ...inner.map((l) => `  ${l}`),
  '    }',
];

/**
 * A read of `out` through an alias, then a write the move would put above the read: the read
 * must count as a read of `out` (or of every output document), or the move would change `g`.
 */
const alias = (bind: string[], read: string) => [
  "    out.set('h', { f: 'old' });",
  ...bind.map((l) => `    ${l}`),
  `    const v = ${read};`,
  "    out.set('h', { f: 'new' });",
  "    out.set('r', { g: v });",
];
/** The spec owner's rule: code or a call the canvas cannot follow turns every move off. */
const OFF = /^Moves are off because this script has code steps, or names or calls the canvas/;
const NOT_SET = "    if (!inn.value('BGM', '1225')) return ctx.skip('none');";

/** [name, the lines after `const out = ctx.newDoc();`, the step moved, where to, why refused]. */
const CASES: Array<[string, string[], StepPath, number, RegExp | null]> = [
  [
    'a counter call never moves above a continue guard',
    LOOP(["    ctx.counters.next('k');"]),
    [1, 1],
    0,
    /may stop the run/,
  ],
  [
    'an emit never moves above an early return',
    [...DOCS, EARLY, '    ctx.emit(e1);'],
    [4],
    3,
    /may stop the run/,
  ],
  [
    'a write never moves above an early return',
    [EARLY, "    out.set('header', { a: '1' });"],
    [2],
    1,
    /may stop the run/,
  ],
  ['a skip guard and a fail guard never swap', [SKIP, FAIL], [2], 1, /may stop the run/],
  [
    'a require never moves above a skip guard',
    [SKIP, "    const r = inn.require('DTM', 'C507.2380');"],
    [2],
    1,
    /may stop the run/,
  ],
  [
    'a set and a remove of a record never swap',
    ["    out.set('header', { a: '1' });", "    out.remove('header');"],
    [2],
    1,
    /output document/,
  ],
  [
    'two writes to one document never swap: they order its records',
    ["    out.set('header', { a: '1' });", "    out.add('lines', { n: '1' });"],
    [2],
    1,
    /output document/,
  ],
  [
    'two chains never swap',
    [...DOCS, ...FILL, '    ctx.chain(e1);', '    ctx.chain(e2);'],
    [6],
    5,
    /two chain calls/,
  ],
  [
    'two emits never swap',
    [...DOCS, ...FILL, '    ctx.emit(e1);', '    ctx.emit(e2);'],
    [6],
    5,
    /two emits/,
  ],
  [
    'two setBusinessRef calls never swap',
    [...DOCS, "    ctx.setBusinessRef('A');", "    ctx.setBusinessRef('B');", '    ctx.emit(e1);'],
    [4],
    3,
    /Q-770/,
  ],
  [
    'two log lines never swap',
    ["    ctx.log.info('a');", "    ctx.log.info('b');"],
    [2],
    1,
    /two log lines/,
  ],
  [
    'a log line never moves past a step that may fail',
    ["    ctx.log.info('a');", "    const r = inn.require('BGM', '1225');"],
    [1],
    2,
    /may fail/,
  ],
  [
    'two steps that may fail never swap',
    ["    const r = inn.require('BGM', '1225');", `    const d = ${DATE};`],
    [2],
    1,
    /may fail/,
  ],
  [
    'two code steps never swap',
    ['    let n = 1;', '    n += 1;', '    n *= 3;', "    out.set('h', { n: String(n) });"],
    [3],
    2,
    OFF,
  ],
  [
    'a read never crosses a write to the input (code-like: may change anything)',
    [
      "    inn.one('BGM')?.set('1004', 'Z');",
      "    const v = inn.value('BGM', '1004');",
      "    out.set('h', { v: v });",
    ],
    [2],
    1,
    OFF,
  ],
  [
    'a read that cannot fail may cross a guard',
    [SKIP, FAIL, "    const v = inn.value('BGM', '1004');"],
    [3],
    1,
    null,
  ],
  [
    'a counter call may cross a write',
    ["    ctx.counters.next('k');", "    out.set('header', { a: '1' });"],
    [1],
    2,
    null,
  ],
  [
    'setBusinessRef may cross a write that may fail (a failed run drops both)',
    ["    ctx.setBusinessRef('A');", `    out.set('header', { d: ${DATE} });`],
    [1],
    2,
    null,
  ],
  [
    'a require may cross a counter call (a failed run drops the counter)',
    ["    ctx.counters.next('k');", "    const r = inn.require('BGM', '1225');"],
    [2],
    1,
    null,
  ],
  [
    'writes to two documents may swap',
    [...DOCS, "    out.set('header', { a: '1' });", "    e1.set('h', { x: '1' });"],
    [4],
    3,
    null,
  ],
  [
    'a log line may cross a state write',
    ["    ctx.state.set('ns', 'k', 'v');", "    ctx.log.info('a');"],
    [2],
    1,
    null,
  ],
  [
    'a step never crosses a loop that may return early',
    [
      "    for (const sg of inn.all('SG25')) {",
      "      if (!sg.one('QTY')) return out;",
      '    }',
      "    out.set('header', { a: '1' });",
    ],
    [2],
    1,
    /may stop the run/,
  ],
  [
    'a read of a node that may be null never moves above the guard that checks it',
    [
      "    const dtm = inn.one('DTM');",
      "    if (!dtm) return ctx.skip('no date');",
      "    const d = dtm.get('C507.2380');",
    ],
    [3],
    2,
    /may stop the run/,
  ],
  [
    'a skip that is not returned still stops: nothing crosses it',
    ["    ctx.counters.next('k');", "    ctx.skip('s');"],
    [2],
    1,
    /may stop the run/,
  ],
  [
    'a read through `a ?? b` (get or create) never lets a write to that document cross it',
    alias(["const n = out.one('h') ?? out.add('h');"], "n.get('f')"),
    [4],
    3,
    /output document/,
  ],
  [
    'a read through `null ?? out` never lets a write to that document cross it',
    alias(['const o = null ?? out;'], "o.value('h', 'f')"),
    [4],
    3,
    /output document/,
  ],
  [
    'a read through `a || b` never lets a write to that document cross it',
    alias(["const n = out.one('h') || out.add('h');"], "n.get('f')"),
    [4],
    3,
    OFF,
  ],
  [
    'a read through `a && b` never lets a write to that document cross it',
    alias(["const n = out && out.one('h');"], "n?.get('f')"),
    [4],
    3,
    OFF,
  ],
  [
    'a read through `c ? a : b` never lets a write to that document cross it',
    alias(["const n = out.one('h') ? out.one('h') : out.add('h');"], "n.get('f')"),
    [4],
    3,
    OFF,
  ],
  [
    'a read through parentheses never lets a write to that document cross it',
    alias(['const o = (out);'], "o.value('h', 'f')"),
    [4],
    3,
    /output document/,
  ],
  [
    'a read through a comma expression never lets a write to that document cross it',
    alias(['const o = (0, out);'], "o.value('h', 'f')"),
    [4],
    3,
    OFF,
  ],
  [
    'a read through destructuring never lets a write to that document cross it',
    alias(['const { o } = { o: out };'], "o.value('h', 'f')"),
    [4],
    3,
    /Moves are off/,
  ],
  [
    'a read through a reassigned `let` never lets a write to that document cross it',
    alias(['let o = ctx.newDoc();', 'o = out;'], "o.value('h', 'f')"),
    [5],
    4,
    /Moves are off/,
  ],
  [
    'a read through the return value of a function never lets a write to that document cross it',
    alias(['const pick = (d: typeof out) => d;', 'const o = pick(out);'], "o.value('h', 'f')"),
    [5],
    4,
    /Moves are off/,
  ],
  [
    'a read through an array literal never lets a write to that document cross it',
    alias(['const all = [out];'], "all[0].value('h', 'f')"),
    [4],
    3,
    OFF,
  ],
  [
    'a read through an object literal never lets a write to that document cross it',
    alias(['const box = { d: out };'], "box.d.value('h', 'f')"),
    [4],
    3,
    OFF,
  ],
  [
    'a read through another name for the document never lets a write to that document cross it',
    alias(['const o = out;'], "o.value('h', 'f')"),
    [4],
    3,
    /output document/,
  ],
  [
    'a read through a loop variable over the document never lets a write to it cross the loop',
    [
      "    out.set('h', { f: 'old' });",
      "    for (const x of out.all('h')) {",
      "      ctx.log.info(x.get('f') ?? '-');",
      '    }',
      "    out.set('h', { f: 'new' });",
    ],
    [3],
    2,
    /output document/,
  ],
  [
    'a read through a loop variable over a literal list never lets a write cross the loop',
    [
      "    out.set('h', { f: 'old' });",
      '    for (const x of [out]) {',
      "      ctx.log.info(x.value('h', 'f') ?? '-');",
      '    }',
      "    out.set('h', { f: 'new' });",
    ],
    [3],
    2,
    OFF,
  ],
  [
    'a new document passed on by name keeps its reads and writes order-bound',
    [
      '    const a = ctx.newDoc();',
      "    a.set('h', { f: 'old' });",
      '    const b = a;',
      "    const v = b.value('h', 'f');",
      "    a.set('h', { f: 'new' });",
      "    out.set('r', { g: v });",
    ],
    [5],
    4,
    /output document/,
  ],
  [
    'code never moves above a read it may change',
    [
      "    const v = inn.value('BGM', '1004');",
      "    inn.one('BGM')?.set('1004', 'Z');",
      "    out.set('h', { v: v });",
    ],
    [2],
    1,
    OFF,
  ],
  [
    'a `+` over a value of unknown kind may fail, so it never crosses a guard',
    ["    const s = Symbol('x');", SKIP, "    const t = s + 'x';"],
    [3],
    2,
    OFF,
  ],
  [
    'a loop over a value that may not be a list may fail, so it never crosses a guard',
    [NOT_SET, "    for (const ch of inn.value('BGM', '1225')) {", '      const z = ch;', '    }'],
    [2],
    1,
    /may stop the run/,
  ],
  // Review round 3, probes 6 to 11: code that reassigns or shadows a name the steps rely on. The
  // spec owner's rule turns every move off in such a script (WP-834 round 4).
  [
    'probe 6: code that assigns `inn` turns every move off',
    alias(['inn = out;'], "inn.value('h', 'f')"),
    [4],
    3,
    OFF,
  ],
  [
    'probe 7: code that declares `var inn` turns every move off',
    alias(['var inn = out;'], "inn.value('h', 'f')"),
    [4],
    3,
    OFF,
  ],
  [
    'probe 8: a `const inn` in a loop turns every move off',
    [
      "    out.set('h', { f: 'old' });",
      "    for (const x of out.all('h')) {",
      '      const inn = out;',
      "      const v = inn.value('h', 'f');",
      "      out.set('h', { f: 'new' });",
      "      out.set('r', { g: v });",
      '    }',
    ],
    [2, 2],
    1,
    OFF,
  ],
  [
    'probe 9: a loop item named `inn` turns every move off',
    [
      "    out.set('h', { f: 'old' });",
      "    for (const inn of out.all('h')) {",
      "      const v = inn.get('f');",
      "      out.set('h', { f: 'new' });",
      "      out.set('r', { g: v });",
      '    }',
    ],
    [2, 1],
    0,
    OFF,
  ],
  [
    'probe 10: a `const ctx` in a loop turns every move off',
    [
      "    out.set('h', { f: 'old' });",
      "    for (const x of out.all('h')) {",
      '      const ctx = { fmt: out };',
      "      const v = ctx.fmt.value('h', 'f');",
      "      out.set('h', { f: 'new' });",
      "      out.set('r', { g: v });",
      '    }',
    ],
    [2, 2],
    1,
    OFF,
  ],
  [
    'probe 11: code that declares a name a step binds turns every move off',
    [
      '    const e1 = ctx.newDoc();',
      "    e1.set('h', { f: 'old' });",
      "    out.set('h', { f: 'old' });",
      '    const o = out;',
      "    for (const x of out.all('h')) {",
      '      let o = e1, unused = 1;',
      "      const v = o.value('h', 'f');",
      "      e1.set('h', { f: 'new' });",
      "      out.set('r', { g: v });",
      '    }',
    ],
    [5, 2],
    1,
    OFF,
  ],
  // Probes 12 to 15: a call that reads a binding through a closure, a hoisted function or `eval`.
  [
    'probe 12: a closure turns every move off (the binding moved below the call)',
    [
      '    const f = () => a;',
      "    const a = 'x';",
      '    const z = f();',
      "    out.set('r', { g: z });",
    ],
    [2],
    3,
    OFF,
  ],
  [
    'probe 12: a closure turns every move off (the call moved above the binding)',
    [
      '    const f = () => a;',
      "    const a = 'x';",
      '    const z = f();',
      "    out.set('r', { g: z });",
    ],
    [3],
    2,
    OFF,
  ],
  [
    'probe 13: a hoisted function turns every move off',
    [
      '    function g() {',
      '      return a;',
      '    }',
      "    const a = 'x';",
      '    const z = g();',
      "    out.set('r', { g: z });",
    ],
    [2],
    3,
    OFF,
  ],
  [
    'probe 14: a closure over an output document turns every move off',
    [
      "    const f = () => e1.set('h', { x: '1' });",
      '    const e1 = ctx.newDoc();',
      '    f();',
      "    out.set('r', { g: 'ok' });",
    ],
    [2],
    3,
    OFF,
  ],
  [
    'probe 15: `eval` turns every move off',
    ["    const a = 'x';", "    const z = eval('a');", "    out.set('r', { g: z });"],
    [2],
    1,
    OFF,
  ],
  // Review round 4, probes N1 to N9: code text that pattern matching misread, and getters built
  // from bound built-ins. Code or a call the canvas cannot follow now turns every move off.
  [
    'round-4 probe N1: `(inn) = out` turns every move off',
    alias(['(inn) = out;'], "inn.value('h', 'f')"),
    [4],
    3,
    OFF,
  ],
  [
    'round-4 probe N2: a comment before `=` turns every move off',
    alias(['inn /* c */ = out;'], "inn.value('h', 'f')"),
    [4],
    3,
    OFF,
  ],
  [
    'round-4 probe N3: a line comment before `=` turns every move off',
    alias(['inn // reuse', '= out;'], "inn.value('h', 'f')"),
    [4],
    3,
    OFF,
  ],
  [
    'round-4 probe N4: an escaped `inn` turns every move off',
    alias(['\\u0069nn = out;'], "inn.value('h', 'f')"),
    [4],
    3,
    OFF,
  ],
  [
    'round-4 probe N5: `(ctx) = …` turns every move off',
    alias(['(ctx) = { fmt: out };'], "ctx.fmt.value('h', 'f')"),
    [4],
    3,
    OFF,
  ],
  [
    'round-4 probe N6: a method hidden by a comment turns every move off (binding moved down)',
    [
      '    Object.assign(globalThis, { g() /* c */ { return a; } });',
      "    const a = 'x';",
      '    const z = g();',
      "    out.set('r', { g: z });",
    ],
    [2],
    3,
    OFF,
  ],
  [
    'round-4 probe N6: a method hidden by a comment turns every move off (call moved up)',
    [
      '    Object.assign(globalThis, { g() /* c */ { return a; } });',
      "    const a = 'x';",
      '    const z = g();',
      "    out.set('r', { g: z });",
    ],
    [3],
    2,
    OFF,
  ],
  [
    'round-4 probe N7: a getter installed by a call the canvas cannot follow turns every move off',
    [
      "    Object.defineProperty(globalThis, 'gx', { get: Array.prototype.shift.bind(['a', 'b']) });",
      '    const a = gx;',
      '    const b = gx;',
      "    out.set('r', { a: a, b: b });",
    ],
    [3],
    2,
    OFF,
  ],
  [
    'round-4 probe N8: a getter installed by a code step turns every move off',
    [
      "    void 0, Object.defineProperty(globalThis, 'gx', { get: Array.prototype.shift.bind(['a', 'b']) });",
      '    const a = gx;',
      '    const b = gx;',
      "    out.set('r', { a: a, b: b });",
    ],
    [3],
    2,
    OFF,
  ],
  [
    'round-4 probe N9: a getter on Object.prototype turns every move off',
    [
      "    Object.defineProperty(Object.prototype, 'zz', { get: Array.prototype.shift.bind(['a', 'b']) });",
      "    for (const sg of inn.all('SG25')) {",
      '      const a = sg.zz;',
      '      const b = sg.zz;',
      "      out.set('r', { a: a, b: b });",
      '    }',
    ],
    [2, 2],
    1,
    OFF,
  ],
  [
    'round-4 note N10: a name the script never binds may throw, so it never crosses a guard',
    [SKIP, '    const z = notDeclaredAnywhere;'],
    [2],
    1,
    /may stop the run/,
  ],
  // Review round 5, probes F1 to F4: the Function constructor and Object reached through
  // `ctx.fmt` and `ctx.codes`. Only the exact modelled calls are known; anything else is opaque.
  [
    'round-5 probe F1: `ctx.fmt.constructor.constructor` and a `toString` key turn every move off',
    [
      '    const f = ctx.fmt.constructor.constructor(\'this.o.set("h", { f: "evil" }); return "x"\');',
      "    out.set('h', { f: 'old' });",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the probe's script holds a template literal
      '    const z = `${{ toString: f, o: out }}`;',
      "    out.set('h', { f: 'new' });",
    ],
    [3],
    4,
    OFF,
  ],
  [
    'round-5 probe F2: getters installed through `ctx.fmt.constructor` turn every move off',
    [
      "    const ap = ctx.fmt.constructor.getPrototypeOf(['x']);",
      "    const g = ctx.fmt.pad.bind.call(ap.shift, ['a', 'b']);",
      "    ctx.fmt.constructor.defineProperty(ctx.fmt.constructor.prototype, 'zz', { get: g });",
      '    const a = inn.zz;',
      '    const b = inn.zz;',
      "    out.set('r', { a: a, b: b });",
    ],
    [5],
    4,
    OFF,
  ],
  [
    'round-5 probe F3: a counting getter made by `ctx.fmt.constructor.constructor` turns every move off',
    [
      "    const g = ctx.fmt.constructor.constructor('globalThis.n = (globalThis.n || 0) + 1; return String(globalThis.n)');",
      "    ctx.fmt.constructor.defineProperty(ctx.fmt.constructor.prototype, 'zz', { get: g });",
      '    const a = inn.zz;',
      '    const b = inn.zz;',
      "    out.set('r', { a: a, b: b });",
    ],
    [4],
    3,
    OFF,
  ],
  [
    'round-5 probe F4: the same through `ctx.codes` turns every move off',
    [
      "    const g = ctx.codes.constructor.constructor('globalThis.n = (globalThis.n || 0) + 1; return String(globalThis.n)');",
      "    ctx.codes.constructor.defineProperty(ctx.codes.constructor.prototype, 'zz', { get: g });",
      '    const a = inn.zz;',
      '    const b = inn.zz;',
      "    out.set('r', { a: a, b: b });",
    ],
    [4],
    3,
    OFF,
  ],
];

describe('WP-834 deliverable 3 a move never changes what a run does', () => {
  for (const [name, lines, at, to, why] of CASES) {
    it(`WP-834 deliverable 3 REQ-SCR-007 Q-770 ${name}`, async () => {
      const g = graphOf(
        mapping(['    const out = ctx.newDoc();', ...lines, '    return out;'].join('\n')),
      );
      const before = await runs(g);
      if (why === null) {
        expect(await runs(ok(moveStep(g, at, to)))).toEqual(before);
      } else {
        const result = moveStep(g, at, to);
        expect(isEditFailure(result) && result.reason, name).toMatch(why);
        expect(await runs(forced(g, at, to))).not.toEqual(before);
      }
    });
  }

  it('WP-834 deliverable 3 code, a call the canvas cannot follow or a name bound again turns every move off', () => {
    // The spec owner's rule (after review round 4): moves only in scripts of canvas steps.
    const lines = (extra: string[], inLoop: string[] = []) =>
      graphOf(
        mapping(
          [
            '    const out = ctx.newDoc();',
            "    const a = inn.value('BGM', '1004');",
            "    const b = inn.value('BGM', '1225');",
            "    for (const sg of inn.all('SG25')) {",
            ...inLoop.map((l) => `      ${l}`),
            '    }',
            ...extra.map((l) => `    ${l}`),
            "    out.set('h', { a: a ?? '', b: b ?? '' });",
            '    return out;',
          ].join('\n'),
        ),
      );
    const plain = lines([]);
    expect(movesOff(plain)).toBeNull();
    expect(canMoveStep(plain, [2], 1)).toBe(true);
    const off: Array<[string, MappingGraph]> = [
      ['a code step', lines(["if (inn.value('BGM', '1225') === 'Z') ctx.log.info('c');"])],
      ['a code step in a loop', lines([], ['sg.x = 1;'])],
      ['a top-level call', lines(['helper(a);'])],
      ['an unknown method in a bind', lines(['const c = Math.max(1, 2);'])],
      ['a write to the input', lines(["inn.one('BGM')?.set('1004', 'Z');"])],
      ['ctx handed on whole', lines(['const c = ctx;'])],
      ['a name bound twice', lines(["for (const sg of inn.all('SG2')) {", '}'])],
      ['a parameter name bound again', lines([], ['const inn = sg;'])],
    ];
    for (const [what, g] of off) {
      expect(movesOff(g), what).toBe(MOVES_OFF);
      const result = moveStep(g, [2], 1);
      expect(isEditFailure(result) && result.reason, what).toBe(MOVES_OFF);
    }
  });

  it('WP-834 deliverable 3 a state write added after a next guard never moves above it (addGuard, addAction)', async () => {
    const loop = ["    for (const sg of inn.all('SG25')) {", '    }'];
    let g = graphOf(
      mapping(['    const out = ctx.newDoc();', ...loop, '    return out;'].join('\n')),
    );
    const qty = { kind: 'field' as const, path: 'SG25/QTY', field: '6063' };
    g = ok(
      addGuard(g, { scope: [1], when: [{ test: 'missing', value: qty }], stop: { stop: 'next' } }),
    );
    const value = { kind: 'field' as const, path: 'SG25', field: 'x' };
    const key = { kind: 'text' as const, text: 'party' };
    g = ok(addAction(g, { scope: [1], action: { action: 'state.set', ns: 'seen', key, value } }));
    expect(listSteps(g).map((s) => s.step.kind)).toEqual([
      'bind',
      'loop',
      'guard',
      'effect',
      'return',
    ]);
    expect(canMoveStep(g, [1, 1], 0)).toBe(false);
    expect(isEditFailure(moveStep(g, [1, 0], 1))).toBe(true);
    expect(await runs(forced(g, [1, 1], 0))).not.toEqual(await runs(g));
  });

  it('WP-834 Q-1011 a separate set stays right after the write it joins', async () => {
    const g = graphOf(
      mapping(
        [
          "    const fields = { po: 'from-variable' };",
          '    const out = ctx.newDoc();',
          "    out.set('header', fields);",
          '    return out;',
        ].join('\n'),
      ),
    );
    const to = { path: 'header', field: 'po' };
    const joined = ok(
      addWrite(g, { scope: [], to, value: { kind: 'lit', value: 'dropped' }, write: [2] }),
    );
    expect(joined.body).toHaveLength(5);
    expect(canMoveStep(joined, [3], 2)).toBe(false);
    expect(await runs(forced(joined, [3], 2))).not.toEqual(await runs(joined));
  });
});

// ---- properties ----

const runCount = (() => {
  const n = Number.parseInt(process.env.SPUR_PROPERTY_RUNS ?? '', 10);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, 1_000) : 60;
})();

/**
 * Statements a generated script is made of; `N` becomes the statement's number. All are canvas
 * steps: code or a call the canvas cannot follow turns every move off (see OPAQUE).
 */
const MENU: string[][] = [
  ["const vN = inn.value('BGM', '1004');"],
  ["const rN = inn.require('BGM', '1225');"],
  [`const dN = ${DATE};`],
  ["const cN = ctx.codes.lookup('units', inn.value('BGM', '1004') ?? '');"],
  ["ctx.log.info('mN');"],
  ["ctx.counters.next('k');"],
  ["ctx.counters.next('k2');"],
  ["ctx.state.set('ns', 'k', 'N');"],
  ["const sN = ctx.state.get('ns', 'k');"],
  ["ctx.setBusinessRef('bN');"],
  ["out.set('header', { a: 'N' });"],
  ["out.set('header', { b: 'N' });"],
  ["out.add('lines', { n: 'N' });"],
  ["out.remove('header');"],
  ["e1.set('h', { x: 'N' });"],
  ['ctx.emit(e1);'],
  ['ctx.emit(e2);'],
  ['ctx.chain(e1);'],
  ['ctx.chain(e2);'],
  ["if (inn.value('BGM', '1225') === '1') return ctx.skip('sN');"],
  ["if (!inn.one('DTM')) return ctx.fail('FN', 'm');"],
  ["if (inn.value('BGM', '1004') === 'PO-2') return out;"],
  [
    "for (const gN of inn.all('SG25')) {",
    "  if (!gN.one('QTY')) continue;",
    "  ctx.counters.next('k');",
    "  out.add('lines', { n: gN.get('x') ?? 'N' });",
    "  ctx.log.info('lN');",
    '}',
  ],
  // Next to each other, so moves meet the fail rule often.
  ["ctx.log.info('pN');", "const qN = inn.require('BGM', '1225');", "ctx.log.info('qN');"],
  ["const yN = inn.require('BGM', '1225');", `const zN = ${DATE};`],
];

/** Statements that turn every move off: code, and calls the canvas cannot follow. */
const OPAQUE: string[][] = [
  ['let nN = 1;', 'nN += 1;'],
  ["const fN = () => 'N';", 'ctx.log.info(fN());'],
  ["if (inn.value('BGM', '1225') === 'N') ctx.counters.next('kc');"],
  ["inn.one('BGM')?.set('1004', 'N');"],
  ['const hN = Math.max(1, N);'],
  // Round 5: only the exact modelled `ctx.fmt` and `ctx.codes` calls are known.
  ["const fN = ctx.fmt.constructor.constructor('return 1');"],
  ['ctx.codes.constructor.keys(e1);'],
  ["const tN = ctx.fmt.pad.call(null, 'N', 3);"],
  ['const kN = ctx.fmt;'],
  ["const oN = { toString: 'N' };"],
  ["const wN = { __proto__: 'N' };"],
];

/**
 * Every script starts with two reads that may swap and two calls of one counter that may not, so
 * each case has at least one allowed move and one move the order rules refuse.
 */
const script = (items: string[][]) =>
  mapping(
    [
      'const out = ctx.newDoc();',
      'const e1 = ctx.newDoc();',
      'const e2 = ctx.newDoc();',
      "e2.set('h', { x: 'e2' });",
      "const p = inn.value('BGM', '1004');",
      "const q = inn.value('BGM', '1225');",
      "ctx.counters.next('k0');",
      "ctx.counters.next('k0');",
      ...items.flatMap((lines, i) => lines.map((l) => l.replace(/N/g, String(i)))),
      'return out;',
    ]
      .map((l) => `    ${l}`)
      .join('\n'),
  );

/** Every move of every step to every other place in its body: [where, to, refusal or null]. */
function allMoves(g: MappingGraph): Array<[StepPath, number, string | null]> {
  const moves: Array<[StepPath, number, string | null]> = [];
  for (const { at } of listSteps(g)) {
    const length = (stepsIn(g, at.slice(0, -1)) as readonly Step[]).length;
    for (let to = 0; to < length; to++) {
      if (to === at.at(-1)) continue;
      const result = moveStep(g, at, to);
      expect(isEditFailure(result)).toBe(!canMoveStep(g, at, to));
      moves.push([at, to, isEditFailure(result) ? result.reason : null]);
    }
  }
  return moves;
}

const ALL = MENU.map((_, i) => i);
/** Reads, requires, dates, code lists and logs: where the fail rule applies. */
const FOCUSED = ALL.filter((i) =>
  /require|fmt\.|codes\.|log\.|inn\.value/.test((MENU[i] as string[]).join('\n')),
);

describe('WP-834 deliverable 3 every allowed move is property-tested in the sandbox', () => {
  const menus: Array<[string, number[]]> = [
    ['guards, requires, writes, removes, emits, chains, counters and logs', ALL],
    ['reads, requires, dates, code lists and logs', FOCUSED],
  ];
  for (const [what, menu] of menus) {
    it(`WP-834 deliverable 3 REQ-SCR-007 Q-770 a move allowed in a script of ${what} behaves the same on every input (${runCount} cases)`, async () => {
      const tally = { applied: 0, refused: 0 };
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.constantFrom(...menu), { minLength: 2, maxLength: 7 }),
          fc.nat(),
          async (picks, pick) => {
            const g = graphOf(script(picks.map((i) => MENU[i] as string[])));
            expect(movesOff(g)).toBeNull();
            const moves = allMoves(g);
            const allowed = moves.filter((m) => m[2] === null);
            // The prefix guarantees both, so the counts below hold by construction.
            if (moves.some((m) => m[2]?.startsWith('The step would swap places'))) {
              tally.refused += 1;
            }
            const [at, to] = allowed[pick % allowed.length] as [StepPath, number, null];
            tally.applied += 1;
            const moved = ok(moveStep(g, at, to));
            expect(await runs(moved), printMapping(moved)).toEqual(await runs(g));
          },
        ),
        { numRuns: runCount },
      );
      expect(tally.applied).toBe(runCount);
      expect(tally.refused).toBe(runCount);
    }, 600_000);
  }

  it(`WP-834 deliverable 3 a script with code or a call the canvas cannot follow allows no move (${runCount} cases)`, () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...ALL), { maxLength: 6 }),
        fc.constantFrom(...OPAQUE),
        fc.nat(),
        (picks, odd, where) => {
          const items = picks.map((i) => MENU[i] as string[]);
          items.splice(where % (items.length + 1), 0, odd);
          const g = graphOf(script(items));
          expect(movesOff(g)).toBe(MOVES_OFF);
          for (const [, , why] of allMoves(g)) expect(why).not.toBeNull();
        },
      ),
      { numRuns: runCount },
    );
  });
});
