import type { ScriptInput } from '@spur/ports';
import { scriptInput } from '@spur/ports/contract';
import { expect } from 'vitest';
import { type MappingGraph, printMapping } from '../src/index.ts';
import { behaviour, mapping } from './helpers.ts';

// Scripts whose moves are on, and what they do on inputs that take each branch (WP-834
// deliverable 3). moves.test.ts and the WP-921 drag property in property.test.ts share them.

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
export const INPUTS = [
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

/** What a script's source does on every input; it must compile. */
export async function runsOf(source: string): Promise<unknown[]> {
  const results: unknown[] = [];
  for (const i of INPUTS) results.push(perKey((await behaviour(source, i)) as Effects));
  expect((results[0] as { compiled: boolean }).compiled, source).toBe(true);
  return results;
}

/** What the script does on every input. */
export const runs = (graph: MappingGraph): Promise<unknown[]> => runsOf(printMapping(graph));

export const DATE = "ctx.fmt.date(inn.value('DTM', 'C507.2380') ?? '', 'CCYYMMDD', 'ISO')";

/**
 * Statements a generated script is made of; `N` becomes the statement's number. All are canvas
 * steps: code or a call the canvas cannot follow turns every move off (see OPAQUE).
 */
export const MENU: string[][] = [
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

/**
 * Every script starts with two reads that may swap and two calls of one counter that may not, so
 * each case has at least one allowed move and one move the order rules refuse.
 */
export const script = (items: string[][]) =>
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
