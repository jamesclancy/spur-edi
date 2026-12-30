import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type GrammarSource, grammarSource, parseGrammar } from '@spur/grammar';
import type { ScriptInput, ScriptResult, ScriptSession } from '@spur/ports';
import { DEFAULT_SCRIPT_LIMITS, fakeScriptHost, scriptInput } from '@spur/ports/contract';
import { compileMapping, createQuickJsRuntime } from '@spur/script-runtime';
import type { MappingTestCase, MessageRef } from '@spur/script-runtime/test-bench';
import { expect } from 'vitest';
import {
  type Expr,
  isParseFailure,
  listSteps,
  type MappingGraph,
  printMapping,
  printStep,
  type Step,
  subExprs,
} from '../src/index.ts';
import { parseMapping } from '../src/parse.ts';

// Tests only: the sandbox comparison runs through @spur/script-runtime (WP-830 test plan).

const repo = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
export const readRepoFile = (path: string): string => readFileSync(repo(path), 'utf8');

/** SPEC-Q-953: the WP-207 sample mapping folders, read in place and never changed. */
export const SAMPLES = [
  'edifact-orders-to-json',
  'orders-skip-and-fail',
  'csv-orders-to-edifact',
  'x12-demo-to-xml',
] as const;

export const ALL_SAMPLE_GRAMMARS: GrammarSource = grammarSource(
  (
    JSON.parse(readRepoFile('packages/grammar-packs/samples/manifest.json')) as {
      samples: Array<{ path: string; format: 'yaml' | 'json' }>;
    }
  ).samples.map((s) =>
    parseGrammar(readRepoFile(`packages/grammar-packs/samples/${s.path}`), s.format),
  ),
);

export interface SampleFolder {
  source: string;
  from: MessageRef;
  to: MessageRef;
  cases: MappingTestCase[];
}

export function loadSample(name: string): SampleFolder {
  const dir = repo(`packages/test-fixtures/mappings/samples/${name}`);
  const ref = JSON.parse(readFileSync(join(dir, 'mapping.json'), 'utf8')) as {
    from: MessageRef;
    to: MessageRef;
  };
  const casesDir = join(dir, 'cases');
  const cases = readdirSync(casesDir)
    .sort()
    .map((id): MappingTestCase => {
      const files = readdirSync(join(casesDir, id));
      const pick = (prefix: string) => files.find((f) => f.startsWith(`${prefix}.`));
      const expected = pick('expected');
      const ctx = join(casesDir, id, 'ctx.json');
      return {
        id,
        name: id,
        input: readFileSync(join(casesDir, id, pick('input') as string)),
        expected: expected === undefined ? null : readFileSync(join(casesDir, id, expected)),
        ctxFixture: existsSync(ctx) ? JSON.parse(readFileSync(ctx, 'utf8')) : {},
      };
    });
  return { source: readFileSync(join(dir, 'mapping.ts'), 'utf8'), ...ref, cases };
}

/** Parses a script that must have a graph. */
export function graphOf(source: string): MappingGraph {
  const result = parseMapping(source);
  if (isParseFailure(result)) throw new Error(`no graph: ${result.reason}`);
  return result;
}

/** The graph without source spans and layouts, which differ between a script and its printed form. */
export function withoutSpans(graph: MappingGraph): MappingGraph {
  const strip = (steps: Step[]): Step[] =>
    steps.map((s) => {
      const { span: _span, layout: _layout, ...rest } = s;
      if (rest.kind === 'loop') return { ...rest, body: strip(rest.body) };
      if (rest.kind === 'guard') return { ...rest, stop: strip([rest.stop])[0] as Step };
      return rest;
    });
  const { layout: _layout, ...rest } = graph;
  return { ...rest, body: strip(graph.body) };
}

/** Prints the parsed script, and checks that print-parse-print is a fixed point. */
export function roundTrip(source: string): string {
  const printed = printMapping(graphOf(source));
  const again = graphOf(printed);
  expect(printMapping(again)).toBe(printed);
  expect(withoutSpans(graphOf(printMapping(again)))).toEqual(withoutSpans(again));
  return printed;
}

/** Wraps a `map` body in a mapping module over the sandbox's default input (ORDERS). */
export const mapping = (body: string, prefix = ''): string =>
  `import { defineMapping } from '@spur/mapping-sdk';
${prefix}
export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
${body}
  },
});
`;

/** What a script did: compile failure, or its whole result without source locations. */
export type Behaviour =
  { compiled: false } | (Omit<ScriptResult, 'outcome'> & { compiled: true; outcome: unknown });

let session: Promise<ScriptSession> | null = null;

/** One sandbox session per test file, closed by `closeSandbox`. */
export async function closeSandbox(): Promise<void> {
  const open = session;
  session = null;
  if (open) await (await open).close();
}

/** Compiles and runs a mapping in the QuickJS sandbox on `input`. */
export async function behaviour(source: string, input: ScriptInput = scriptInput()) {
  const compiled = await compileMapping({ entry: { path: 'mapping.ts', source } });
  if (!compiled.ok) return { compiled: false } as Behaviour;
  session ??= createQuickJsRuntime().open({ ...DEFAULT_SCRIPT_LIMITS, cpuMillis: 2_000 });
  const result = await (await session).run(
    {
      kind: 'mapping',
      mappingVersionId: '0190a000-0000-7000-8000-0000000000b1',
      compiledJs: compiled.compiledJs,
      sourceMap: compiled.sourceMap,
      sdkVersion: compiled.sdkVersion,
      sourceHash: compiled.sourceHash,
    },
    input,
    fakeScriptHost(),
  );
  // The location of an error moves with the printed layout; what happened must not.
  const { outcome, ...rest } = result;
  const { location: _location, ...where } = outcome as { location?: unknown };
  return { compiled: true, ...rest, outcome: where } as Behaviour;
}

/** Runs a script as written and as printed; both must behave the same. Returns the printed text. */
export async function sameBehaviour(source: string, input?: ScriptInput): Promise<string> {
  const printed = roundTrip(source);
  const before = await behaviour(source, input);
  expect(before.compiled, 'the script as written compiles').toBe(true);
  expect(await behaviour(printed, input)).toEqual(before);
  return printed;
}

/**
 * Names used where they are not declared: every reference, bare call or code-step word naming a
 * variable or loop item of the script must come after its declaration, in the same or an
 * enclosing scope (`before`, the graph the edits started from, adds the names an edit removed).
 * `compileMapping` only bundles, so it cannot see a use before declaration or a
 * use of a removed variable; this check can (review round 1).
 */
export function scopeErrors(graph: MappingGraph, before: MappingGraph = graph): string[] {
  const declared = new Set(
    [...listSteps(graph), ...listSteps(before)].flatMap(({ step }) =>
      step.kind === 'bind' ? [step.name] : step.kind === 'loop' ? [step.item] : [],
    ),
  );
  const errors: string[] = [];
  const words = (text: string) => text.match(/[A-Za-z_$][\w$]*/g) ?? [];
  const names = (e: Expr): string[] => [
    ...(e.kind === 'ref' ? [e.path[0] as string] : []),
    ...(e.kind === 'call' && e.target === null ? [e.method] : []),
    ...(e.kind === 'code' ? words(e.text) : []),
    ...subExprs(e).flatMap(names),
  ];
  const check = (used: string[], visible: ReadonlySet<string>, where: string) => {
    for (const n of used) if (declared.has(n) && !visible.has(n)) errors.push(`${n} in ${where}`);
  };
  const walk = (body: readonly Step[], outer: ReadonlySet<string>) => {
    const visible = new Set(outer);
    for (const s of body) {
      const where = printStep(s).split('\n')[0] as string;
      if (s.kind === 'bind') check(names(s.value), visible, where);
      if (s.kind === 'loop') check(names(s.over), visible, where);
      if (s.kind === 'guard') check(names(s.when), visible, where);
      if (s.kind === 'effect') check(names(s.expr), visible, where);
      if (s.kind === 'return' && s.value) check(names(s.value), visible, where);
      if (s.kind === 'code') check(words(s.text), visible, where);
      if (s.kind === 'loop') walk(s.body, new Set([...visible, s.item]));
      if (s.kind === 'guard') walk([s.stop], visible);
      if (s.kind === 'bind') visible.add(s.name);
      if (s.kind === 'code') for (const w of words(s.text)) if (declared.has(w)) visible.add(w);
    }
  };
  walk(graph.body, new Set());
  return errors;
}
