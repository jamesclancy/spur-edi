import type { ScriptInput } from '@spur/ports';
import { scriptInput } from '@spur/ports/contract';
import { compileMapping } from '@spur/script-runtime';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import {
  addWrite,
  buildValue,
  type CombineForm,
  type ContextValue,
  type Expr,
  isEditFailure,
  isParseFailure,
  type ListedStep,
  listSteps,
  type MappingGraph,
  moveStep,
  moveTargets,
  nodeKey,
  printLayoutBlock,
  printMapping,
  type Step,
  type StepPath,
  stepAt,
  subExprs,
  type WrapSpec,
  type WriteMode,
  wrapInput,
  wrapValue,
  writeState,
} from '../src/index.ts';
import { parseMapping } from '../src/parse.ts';
import { applyEdit, type EditChoice, editChoice, type GeneratedEdit } from './edits.ts';
import { generatedScript, mappingInput, mappingScript } from './generate.ts';
import {
  behaviour,
  closeSandbox,
  loadSample,
  readRepoFile,
  SAMPLES,
  withoutSpans,
} from './helpers.ts';
import { MENU, runsOf, script } from './move-scripts.ts';

afterAll(closeSandbox);

// WP-830 AC3, section 17 Property: generated scripts are parsed and printed; the script as written
// and as printed are compiled and run in the sandbox on a generated input, and must give the same
// result (outputs, emitted and chained documents, business reference, logs, side effects, outcome
// and error message) or both fail to compile. Print-parse-print must be a fixed point.
// SPUR_PROPERTY_RUNS sets the case count: 200 by default, which fits the shared, coverage-run CI
// test shard (1,000 cases passed 300 s there); 1,000 in the dedicated `mapping-graph property`
// CI job, without coverage (spec owner, review round 1); 100,000 nightly; any count locally. SPUR_PROPERTY_SEED and SPUR_PROPERTY_PATH replay a failure fast-check reported.

const runs = (() => {
  const n = Number.parseInt(process.env.SPUR_PROPERTY_RUNS ?? '', 10);
  return Number.isSafeInteger(n) && n > 0 ? n : 200;
})();
const seed = Number.parseInt(process.env.SPUR_PROPERTY_SEED ?? '', 10);
const replay = {
  ...(Number.isSafeInteger(seed) ? { seed } : {}),
  ...(process.env.SPUR_PROPERTY_PATH ? { path: process.env.SPUR_PROPERTY_PATH } : {}),
};

async function sameAsPrinted(source: string, input: ScriptInput): Promise<void> {
  const graph = parseMapping(source);
  // A refused script stays in the code view and is never printed, so its behaviour cannot change.
  if (isParseFailure(graph)) return;
  const printed = printMapping(graph);
  const again = parseMapping(printed);
  if (isParseFailure(again)) throw new Error(`the printed script does not parse: ${again.reason}`);
  expect(printMapping(again)).toBe(printed);
  expect(withoutSpans(again)).toEqual(withoutSpans(parseMapping(printMapping(again)) as never));
  expect(await behaviour(printed, input)).toEqual(await behaviour(source, input));
}

describe('WP-830 AC3 generate and compare', () => {
  it(
    `WP-830 AC3 REQ-WEB-015 parsing and printing never changes what a script does (${runs} cases)`,
    async () => {
      await fc.assert(fc.asyncProperty(mappingScript, mappingInput, sameAsPrinted), {
        numRuns: runs,
        ...replay,
      });
    },
    Math.max(300_000, runs * 300),
  );
});

describe('WP-830 AC3 the property runs nightly with 100,000 cases', () => {
  it('WP-830 AC3 the nightly workflow runs test:property with 100,000 cases in all', () => {
    const nightly = readRepoFile('.github/workflows/nightly.yml');
    const job = nightly.slice(nightly.indexOf('  mapping-graph-property:'));
    const parts = /part: \[([\d, ]+)\]/.exec(job)?.[1]?.split(',').length ?? 1;
    const runs = Number(/SPUR_PROPERTY_RUNS: "(\d+)"/.exec(job)?.[1]);
    expect(parts * runs).toBe(100_000);
    expect(job).toContain('run: pnpm --filter @spur/mapping-graph run test:property');
    expect(job).toMatch(/schedule:|steps:/);
    expect(nightly).toContain('cron:');
  });
});

describe('WP-830 AC3 CI runs 1,000 cases in a dedicated job', () => {
  it('WP-830 AC3 ci.yml runs test:property with SPUR_PROPERTY_RUNS=1000 and no coverage', () => {
    const ci = readRepoFile('.github/workflows/ci.yml');
    const job = ci.slice(ci.indexOf('  mapping-graph-property:'));
    const steps = job.slice(0, job.indexOf('\n\n'));
    expect(steps).toContain('SPUR_PROPERTY_RUNS: "1000"');
    expect(steps).toContain('run: pnpm --filter @spur/mapping-graph run test:property');
    const pkg = JSON.parse(readRepoFile('packages/mapping-graph/package.json')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['test:property']).toContain('--coverage.enabled=false');
  });
});

describe('WP-830 AC3 the generator', () => {
  it('WP-830 AC3 generated scripts mostly have a graph and mostly run to the end', async () => {
    const cases = await fc.sample(fc.tuple(mappingScript, mappingInput), {
      numRuns: 200,
      seed: 830,
    });
    let graphs = 0;
    let finished = 0;
    for (const [source, input] of cases) {
      if (isParseFailure(parseMapping(source))) continue;
      graphs += 1;
      const result = await behaviour(source, input);
      if (result.compiled && (result.outcome as { kind: string }).kind !== 'error') finished += 1;
    }
    expect(graphs).toBeGreaterThanOrEqual(190);
    expect(finished).toBeGreaterThanOrEqual(110);
  }, 120_000);
});

describe('WP-830 AC3 regressions found by the property', () => {
  // Shrunk counterexamples the property found during development (seed 830 unless noted) in printers that
  // lacked one of the fixes; each now has the same behaviour as written and as printed.
  const BGM = (f: Record<string, string>) =>
    scriptInput({
      document: {
        editype: 'edifact',
        messageType: 'ORDERS_D96A',
        tree: { rec: 'ROOT', f: {}, c: [{ rec: 'BGM', f }] },
      },
    });
  const CASES: Array<[string, string, string[], Record<string, string>]> = [
    [
      '(new Date).x() printed as new Date.x()',
      '2729:1:0:1:1:1:1:1',
      [
        'const g@ = (new Date).toString(); r.push(g@);',
        "if ((!inn.value('BGM', '1004'))?.toString?.()) return ctx.skip('skipped');",
      ],
      {},
    ],
    [
      '(a?.b!).c() printed as a?.b!.c()',
      '20:1:1:2:2:3:3:3:3:3:3',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: mapping source text
      ['ctx.log.info(String(String((a?.rec!).toString())));', 'r.push(`a${v++}`);'],
      {},
    ],
    [
      'a statement ended by automatic semicolon insertion, then (1).toFixed(1)',
      '1342:1:2:2:2:2:2:2:5:3:3',
      ["v = (v = true, ''?.toString?.())", '1..toFixed(1);', 'const g@ = String(); r.push(g@);'],
      {},
    ],
    [
      'an array ending in a hole printed one element shorter',
      '80:2:2:3:3:3:4:4',
      ["ctx.setBusinessRef(String([inn.value('BGM', '1004').length, , ]));", 'r.push(true);'],
      { '1004': '' },
    ],
    [
      'an expression statement printed to start like a block',
      '140:2:0:1:3:2:2:2:2:2:2:2',
      ['({  }.k.trim());', "if ((a || 0)?.length) return ctx.skip('skipped');"],
      {},
    ],
    [
      // Review round 1, seed 47323569: refused now, as esbuild and TypeScript read it differently.
      'a statement ended without `;` before a line starting with `[`',
      '4093:2:3:0:2:2:2:2:2:2:2:2:2:2:2:2:2:2:2:2:4:4:4:4:4:4',
      [
        's@: v = v++',
        '[0].join();',
        'ctx.setBusinessRef(String(function () { return String(); }));',
      ],
      {},
    ],
  ];
  for (const [name, path, body, fields] of CASES) {
    it(`WP-830 AC3 ${name} (path ${path})`, async () => {
      await sameAsPrinted(generatedScript(body), BGM(fields));
    });
  }
});

// WP-831: the span-preserving printer over the same generated scripts, unedited (AC1) and after
// one random edit through the canvas's edit operations (AC2, AC4).

/** The graph without layout, and with a code step's automatic `;` written out. */
function normal(graph: MappingGraph): MappingGraph {
  const fix = (steps: Step[]): Step[] =>
    steps.map((s) => {
      if (s.kind === 'loop') return { ...s, body: fix(s.body) };
      if (s.kind === 'code' && s.semicolon) {
        const { semicolon: _semicolon, ...rest } = s;
        return { ...rest, text: `${s.text};` };
      }
      return s;
    });
  const plain = withoutSpans(graph);
  return { ...plain, body: fix(plain.body) };
}

/**
 * Whether a step that shared a line with the step before it now follows another one: the printer
 * then gives it a line of its own, which changes that line too.
 */
function splitsLine(graph: MappingGraph, source: string): boolean {
  const walk = (body: readonly Step[], open: number | null): boolean => {
    let after = open;
    for (const s of body) {
      const l = s.layout;
      if (l && l.lead !== after && !source.slice(l.lead, l.start).includes('\n')) return true;
      if (s.kind === 'loop' && walk(s.body, l?.head?.open ?? null)) return true;
      after = l ? l.trail : null;
    }
    return false;
  };
  return walk(graph.body, graph.layout?.body.open ?? null);
}

/** The text with the piece of `step` (its line break, comments, statement and trailing comment) cut. */
function cut(text: string, step: Step | undefined): string {
  if (!step?.layout) throw new Error('the edited step has no layout');
  return text.slice(0, step.layout.lead) + text.slice(step.layout.trail);
}

/**
 * AC2: the printed text, without the edited step's piece, is the source without that step's
 * piece, but for one `;` the statement before it may need (automatic semicolon insertion).
 */
function onlyThatStep(source: string, graph: MappingGraph, edit: GeneratedEdit, printed: string) {
  const after = parseMapping(printed) as MappingGraph;
  if (splitsLine(edit.graph, source)) return;
  const before = edit.from ? cut(source, stepAt(graph, edit.from)) : source;
  const now = edit.to ? cut(printed, stepAt(after, edit.to)) : printed;
  if (now === before) return;
  let d = 0;
  while (now[d] === before[d]) d += 1;
  expect(now[d], 'only a `;` may be added outside the edited step').toBe(';');
  expect(now.slice(d + 1)).toBe(before.slice(d));
}

// The WP-831 properties parse every case two or three times. Without SPUR_PROPERTY_RUNS (the
// shared, coverage-run CI test shard) they run 100 cases; the dedicated CI job and the nightly
// job set SPUR_PROPERTY_RUNS and run them at that count, like the WP-830 property.
const textRuns = process.env.SPUR_PROPERTY_RUNS ? runs : 100;
const timeout = (perCase: number) => Math.max(120_000, textRuns * perCase);

/** Generated scripts, a quarter of them with Windows line endings (review round 1). */
const anyScript = fc
  .tuple(mappingScript, fc.nat(3))
  .map(([source, n]) => (n === 0 ? source.replace(/\n/g, '\r\n') : source));

/** A line feed not after a carriage return. */
const BARE_LF = /(?<!\r)\n/;

function editedAsPrinted(source: string, choice: EditChoice) {
  const graph = parseMapping(source);
  if (isParseFailure(graph)) return;
  const edit = applyEdit(graph, choice);
  if (!edit) return;
  const printed = printMapping(edit.graph, { original: source });
  const again = parseMapping(printed);
  if (isParseFailure(again)) throw new Error(`the printed script does not parse: ${again.reason}`);
  expect(normal(again)).toEqual(normal(edit.graph));
  // New and reprinted lines end as the source's lines do, so the file keeps one line ending.
  if (source.includes('\r\n')) expect(printed).not.toMatch(BARE_LF);
  // The edited script is a script like any other: unedited, it prints byte for byte.
  expect(printMapping(again, { original: printed })).toBe(printed);
  onlyThatStep(source, graph, edit, printed);
  return { printed, edit };
}

describe('WP-831 AC1 generated scripts print byte for byte', () => {
  it(
    `WP-831 AC1 REQ-WEB-015 parse then print with the original gives the input bytes (${textRuns} cases)`,
    async () => {
      await fc.assert(
        fc.property(anyScript, (source) => {
          const graph = parseMapping(source);
          if (isParseFailure(graph)) return;
          expect(printMapping(graph, { original: source })).toBe(source);
        }),
        { numRuns: textRuns, ...replay },
      );
    },
    timeout(100),
  );
});

describe('WP-831 AC2 AC4 random single-step edits', () => {
  it(
    `WP-831 AC2 REQ-WEB-015 an edit changes only the edited step's text, and parse(print(g)) is g (${textRuns} cases)`,
    async () => {
      await fc.assert(
        fc.property(anyScript, editChoice, (source, choice) => {
          editedAsPrinted(source, choice);
        }),
        { numRuns: textRuns, ...replay },
      );
    },
    timeout(200),
  );

  it(
    `WP-831 AC2 REQ-WEB-015 the same holds for edits of the WP-207 samples, with LF and CRLF (${textRuns} cases)`,
    async () => {
      const samples = SAMPLES.map((name) => loadSample(name).source);
      const sources = [...samples, ...samples.map((s) => s.replace(/\n/g, '\r\n'))];
      await fc.assert(
        fc.property(fc.constantFrom(...sources), editChoice, (source, choice) => {
          editedAsPrinted(source, choice);
        }),
        { numRuns: textRuns, ...replay },
      );
    },
    timeout(200),
  );

  it(
    `WP-831 AC4 REQ-WEB-015 generate and compare holds with span reuse: an edited script behaves as its library print (${textRuns} cases)`,
    async () => {
      await fc.assert(
        fc.asyncProperty(anyScript, editChoice, mappingInput, async (source, choice, input) => {
          const result = editedAsPrinted(source, choice);
          if (!result) return;
          expect(await behaviour(result.printed, input)).toEqual(
            await behaviour(printMapping(result.edit.graph), input),
          );
        }),
        { numRuns: textRuns, ...replay },
      );
    },
    Math.max(300_000, textRuns * 300),
  );

  it('WP-831 AC2 the edit generator mostly makes an edit of each kind', {
    timeout: 120_000,
  }, async () => {
    const cases = await fc.sample(fc.tuple(mappingScript, editChoice), { numRuns: 300, seed: 831 });
    const kinds: Record<string, number> = {};
    for (const [source, choice] of cases) {
      const graph = parseMapping(source);
      if (isParseFailure(graph)) continue;
      const edit = applyEdit(graph, choice);
      if (edit) kinds[edit.kind] = (kinds[edit.kind] ?? 0) + 1;
    }
    for (const kind of ['remove', 'move', 'insert', 'change']) {
      expect(kinds[kind] ?? 0, kind).toBeGreaterThanOrEqual(15);
    }
  });
});

// WP-921 AC4: a drag of a step drops only on a place moveTargets offers, which the canvas and the
// step list show. Over generated scripts whose moves are on (move-scripts.ts), a random drag to
// any offered place prints a script that compiles, keeps the moved step's text and every other
// step's text byte for byte, and does what the original does on every input (no behaviour
// reordered). Like the WP-834 property it runs each case in the sandbox: 60 cases in the shared,
// coverage-run test shard; SPUR_PROPERTY_RUNS (1,000 in the property job, 100,000 nightly) else.
const dragRuns = process.env.SPUR_PROPERTY_RUNS ? runs : 60;
const MENU_ITEMS = MENU.map((_, i) => i);

/** The text of a step's piece: its line break, comments, statement and trailing comment. */
function piece(text: string, step: Step | undefined): string {
  if (!step?.layout) throw new Error('the step has no layout');
  return text.slice(step.layout.lead, step.layout.trail);
}

describe('WP-921 AC4 a drag to any offered place changes no text but the order, and no behaviour', () => {
  it(
    `WP-921 AC4 REQ-WEB-022 REQ-WEB-015 a dragged step prints byte-identical, compiles and behaves the same (${dragRuns} cases)`,
    async () => {
      const tally = { dragged: 0 };
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.constantFrom(...MENU_ITEMS), { minLength: 2, maxLength: 7 }),
          fc.nat(),
          fc.nat(),
          async (picks, pickStep, pickPlace) => {
            const source = script(picks.map((i) => MENU[i] as string[]));
            const graph = parseMapping(source);
            if (isParseFailure(graph)) throw new Error(graph.reason);
            // Every script has two reads that may swap, so some step always has a place.
            const draggable = listSteps(graph).filter(
              (s) => moveTargets(graph, s.at).allowed.length > 0,
            );
            const { at } = draggable[pickStep % draggable.length] as ListedStep;
            const { allowed } = moveTargets(graph, at);
            const to = allowed[pickPlace % allowed.length] as number;
            const moved = moveStep(graph, at, to);
            if (isEditFailure(moved))
              throw new Error(`an offered place was refused: ${moved.reason}`);
            const printed = printMapping(moved, { original: source });
            const again = parseMapping(printed);
            if (isParseFailure(again))
              throw new Error(`the printed script does not parse: ${again.reason}`);
            const now = [...at.slice(0, -1), to];
            expect(piece(printed, stepAt(again, now))).toBe(piece(source, stepAt(graph, at)));
            expect(cut(printed, stepAt(again, now))).toBe(cut(source, stepAt(graph, at)));
            // runsOf expects the first input to compile.
            expect(await runsOf(printed), printed).toEqual(await runsOf(source));
            tally.dragged += 1;
          },
        ),
        { numRuns: dragRuns, ...replay },
      );
      expect(tally.dragged).toBe(dragRuns);
    },
    Math.max(300_000, dragRuns * 300),
  );
});

// WP-922 AC5 (REQ-WEB-024, Q-1171): a drop of a field, a variable or a context value onto a field a
// write already sets, with either choice, over the same generated scripts of canvas steps. The
// printed script compiles, every step but the target write prints byte for byte in its place,
// and runs on the generated inputs differ from the original's only in the target field. Their
// values are literals, so no replace here removes an order-bound call (AC4 covers that). Runs as
// many cases as the WP-921 drag property: 60 in the shared test shard, SPUR_PROPERTY_RUNS else.

/** The writes of a graph that set at least one field in an object literal, with those fields. */
function mappedFields(graph: MappingGraph): Array<{ at: StepPath; path: string; field: string }> {
  const out: Array<{ at: StepPath; path: string; field: string }> = [];
  for (const { at, step } of listSteps(graph)) {
    if (step.kind !== 'effect' || step.expr.kind !== 'call') continue;
    const [path, fields] = step.expr.args;
    if (path?.kind !== 'lit' || typeof path.value !== 'string' || fields?.kind !== 'object') {
      continue;
    }
    for (const f of fields.fields) out.push({ at, path: path.value, field: f.key });
  }
  return out;
}

/** A run with the target field taken out of every record the target path names. */
function withoutField(result: unknown, record: string, field: string): unknown {
  if (Array.isArray(result)) return result.map((r) => withoutField(r, record, field));
  if (result === null || typeof result !== 'object') return result;
  const o = result as Record<string, unknown>;
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) copy[k] = withoutField(v, record, field);
  if (o.rec === record && copy.f && typeof copy.f === 'object') {
    const { [field]: _gone, ...rest } = copy.f as Record<string, unknown>;
    copy.f = rest;
  }
  return copy;
}

const CHOICES: Array<{ mode: WriteMode; combine?: CombineForm }> = [
  { mode: 'replace' },
  { mode: 'combine', combine: { form: 'first' } },
  { mode: 'combine', combine: { form: 'join' } },
  { mode: 'combine', combine: { form: 'join', separator: '' } },
  // biome-ignore lint/suspicious/noTemplateCurlyInString: printed mapping text
  { mode: 'combine', combine: { form: 'join', separator: ' `${x}\\ - ' } },
];
const DROPS: Array<
  | { kind: 'field'; path: string; field: string }
  | { kind: 'variable'; name: string }
  | { kind: 'context'; name: ContextValue }
> = [
  { kind: 'field', path: 'BGM', field: '1004' },
  { kind: 'field', path: 'BGM', field: '1225' },
  { kind: 'field', path: 'DTM', field: 'C507.2380' },
  { kind: 'variable', name: 'p' },
  { kind: 'variable', name: 'q' },
  { kind: 'context', name: 'partners.from.code' },
  { kind: 'context', name: 'messageType' },
];

/** The menu's loop, which writes `lines` per item: every case's script ends with one (WP-922b). */
const LOOP = MENU.findIndex((lines) => lines[0]?.startsWith('for (const gN')) as number;

/**
 * One generated drop: the script's menu items (then the loop), whether the target is in the loop
 * or in `map`'s body, and which target, value and choice to take. Each half always has a mapped
 * field: e2's `h` at top level, the loop's `lines` inside it (WP-922b).
 */
const dropCase = fc.record({
  picks: fc.array(fc.constantFrom(...MENU_ITEMS), { minLength: 0, maxLength: 5 }),
  inLoop: fc.boolean(),
  pickTarget: fc.nat(),
  pickDrop: fc.nat(DROPS.length - 1),
  pickChoice: fc.nat(CHOICES.length - 1),
});
type DropCase = typeof dropCase extends fc.Arbitrary<infer T> ? T : never;
const EXAMPLE: DropCase = { picks: [0], inLoop: true, pickTarget: 0, pickDrop: 3, pickChoice: 1 };

/** The script, the mapped field it drops on, the value and the choice of a generated case. */
function planDrop(c: DropCase) {
  const source = script([...c.picks, LOOP].map((i) => MENU[i] as string[]));
  const graph = parseMapping(source);
  if (isParseFailure(graph)) throw new Error(graph.reason);
  const picked = DROPS[c.pickDrop] as (typeof DROPS)[number];
  const valueAt = (t: { at: StepPath }) =>
    buildValue(graph, { scope: t.at.slice(0, -1), value: picked, before: t.at.at(-1) as number });
  // Targets on the chosen side; for a variable, only where it is visible (e2's `h` comes before
  // p and q; every loop target comes after them, so the loop side always has one).
  const side = mappedFields(graph).filter((t) => t.at.length > 1 === c.inLoop);
  const visible = side.filter((t) => !isEditFailure(valueAt(t) as never));
  const targets = visible.length > 0 ? visible : side;
  const target = targets[c.pickTarget % targets.length] as (typeof targets)[number];
  const scope = target.at.slice(0, -1);
  const to = { path: target.path, field: target.field };
  const tried = valueAt(target);
  // A variable seen nowhere on the top-level side falls back to a field.
  const drop = isEditFailure(tried as never) ? (DROPS[0] as (typeof DROPS)[number]) : picked;
  const value = isEditFailure(tried as never)
    ? buildValue(graph, { scope, value: drop, before: target.at.at(-1) as number })
    : tried;
  if (isEditFailure(value as never)) throw new Error((value as { reason: string }).reason);
  const choice = CHOICES[c.pickChoice] as (typeof CHOICES)[number];
  return { source, graph, target, scope, to, drop, value: value as Expr, choice };
}

describe('WP-922 AC5 a drop on a mapped field changes only the target field', () => {
  it(
    `WP-922 AC5 REQ-WEB-024 Q-1171 replace or combine prints a script that compiles and differs only in the target field (${dragRuns} cases)`,
    async () => {
      const tally = { dropped: 0, inLoop: 0, combined: 0, variables: 0 };
      await fc.assert(
        fc.asyncProperty(dropCase, async (c) => {
          const { source, graph, target, scope, to, drop, value, choice } = planDrop(c);
          const state = writeState(graph, { scope, to, write: target.at });
          if (isEditFailure(state as never) || !('mapped' in state) || !state.mapped) {
            throw new Error(`a written field is not mapped: ${JSON.stringify(state)}`);
          }
          if (drop.kind === 'variable') tally.variables += 1;
          const edited = addWrite(graph, {
            scope,
            to,
            value,
            write: target.at,
            ...choice,
          });
          if (isEditFailure(edited)) throw new Error(`the drop was refused: ${edited.reason}`);
          const printed = printMapping(edited, { original: source });
          const again = parseMapping(printed);
          if (isParseFailure(again)) {
            throw new Error(`the printed script does not parse: ${again.reason}`);
          }
          // Every other step prints byte for byte, in the same order; only the target changed.
          expect(cut(printed, stepAt(again, target.at))).toBe(
            cut(source, stepAt(graph, target.at)),
          );
          expect(listSteps(again)).toHaveLength(listSteps(graph).length);
          const record = target.path.split('/').at(-1) as string;
          // runsOf expects the first input to compile.
          expect(withoutField(await runsOf(printed), record, target.field), printed).toEqual(
            withoutField(await runsOf(source), record, target.field),
          );
          tally.dropped += 1;
          if (scope.length > 0) tally.inLoop += 1;
          if (choice.mode === 'combine') tally.combined += 1;
        }),
        // One fixed case in the loop, dropping a variable with a combine, runs first on every seed;
        // fast-check counts it in numRuns.
        { numRuns: dragRuns, ...replay, examples: [[EXAMPLE]] },
      );
      expect(tally.dropped).toBe(dragRuns);
      expect(tally.inLoop).toBeGreaterThan(0);
      expect(tally.combined).toBeGreaterThan(0);
      expect(tally.variables).toBeGreaterThan(0);
    },
    Math.max(300_000, dragRuns * 300),
  );
});

// WP-923 AC5 (REQ-WEB-023): random palette drops of every function kind onto every edge and output
// field the canvas offers, over the same generated scripts of canvas steps. An edge stands for an
// input of a field's or a variable's value (a path of `subExprs` indexes); a field drop wraps the
// whole value; `ctx.counters.next` replaces a mapped field's value (WP-922's dialog). The printed
// script compiles, parse(print(g)) equals g, every step but the target prints byte for byte and
// the steps keep their order. No sandbox runs, so it runs as many cases as the WP-921 property:
// 60 in the shared test shard, SPUR_PROPERTY_RUNS (1,000 in the property job, 100,000 nightly).

const PALETTE: WrapSpec[] = [
  { fn: 'fmt.date', from: 'CCYYMMDD', to: 'ISO' },
  { fn: 'fmt.decimal', places: 2 },
  { fn: 'fmt.pad', length: 8, char: '0', side: 'right' },
  { fn: 'codes.lookup', list: 'units' },
  { fn: 'codes.reverse', list: 'units', column: 'edi' },
  { fn: 'codes.require', list: 'units' },
  { fn: 'counters.next', key: 'palette', pad: 4 },
  { fn: 'state.get', ns: 'palette' },
];

/**
 * The generated statements, plus writes of several fields, so a wrap that changed another field
 * of the target write would show (review of #53).
 */
const PALETTE_MENU: string[][] = [
  ...MENU,
  ["out.set('header', { a: inn.value('BGM', '1004'), b: 'N', c: p ?? 'N' });"],
  [
    "for (const gN of inn.all('SG25')) {",
    "  out.add('lines', { n: gN.get('x') ?? 'N', m: 'N', o: q ?? gN.get('x') });",
    '}',
  ],
];
const PALETTE_ITEMS = PALETTE_MENU.map((_, i) => i);

interface PaletteTarget {
  at: StepPath;
  field?: string;
  path?: string;
  source: number[];
}

/** Every drop target: each written field and variable value, and every input inside them. */
function paletteTargets(graph: MappingGraph): PaletteTarget[] {
  const out: PaletteTarget[] = [];
  const inputs = (e: Expr, base: Omit<PaletteTarget, 'source'>, source: number[]) => {
    out.push({ ...base, source });
    for (const [i, x] of subExprs(e).entries()) inputs(x, base, [...source, i]);
  };
  for (const { at, step } of listSteps(graph)) {
    if (step.kind === 'bind' && !(step.value.kind === 'call' && step.value.method === 'add')) {
      inputs(step.value, { at }, []);
    }
  }
  for (const t of mappedFields(graph)) {
    const write = stepAt(graph, t.at) as Extract<Step, { kind: 'effect' }>;
    const fields = (write.expr as Extract<Expr, { kind: 'call' }>).args[1] as Extract<
      Expr,
      { kind: 'object' }
    >;
    const value = fields.fields.findLast((f) => f.key === t.field)?.value as Expr;
    inputs(value, { at: t.at, field: t.field, path: t.path }, []);
  }
  return out;
}

/**
 * A step without its spans and with the palette target's value replaced by a marker: the value of
 * output field `field` in its write (a flat key, or `head.sub` in a nested object), else the
 * value a variable binds.
 */
function withoutTarget(step: Step | undefined, field: string | undefined): unknown {
  if (!step) throw new Error('no target step');
  const { span: _span, layout: _layout, ...rest } = step;
  const marker: Expr = { kind: 'lit', value: '<target>' };
  type Obj = Extract<Expr, { kind: 'object' }>;
  const mark = (o: Obj, key: string): Obj => {
    if (o.fields.some((f) => f.key === key)) {
      const i = o.fields.findLastIndex((f) => f.key === key);
      return { ...o, fields: o.fields.map((f, n) => (n === i ? { key, value: marker } : f)) };
    }
    const dot = key.indexOf('.');
    if (dot < 0) throw new Error(`the write has no field ${key}`);
    const head = key.slice(0, dot);
    const i = o.fields.findLastIndex((f) => f.key === head);
    const inner = o.fields[i]?.value;
    if (inner?.kind !== 'object') throw new Error(`the write has no field ${key}`);
    const value = mark(inner, key.slice(dot + 1));
    return { ...o, fields: o.fields.map((f, n) => (n === i ? { key: head, value } : f)) };
  };
  if (field === undefined) {
    if (rest.kind !== 'bind') throw new Error('a variable target is not a binding');
    return { ...rest, value: marker };
  }
  const write = rest.kind === 'effect' ? rest.expr : rest.kind === 'bind' ? rest.value : null;
  if (write?.kind !== 'call' || write.args[1]?.kind !== 'object') {
    throw new Error('the target step is not a write with fields');
  }
  const args = [write.args[0], mark(write.args[1], field), ...write.args.slice(2)];
  const call = { ...write, args };
  return rest.kind === 'effect' ? { ...rest, expr: call } : { ...rest, value: call };
}

describe('WP-923 AC5 a palette drop changes only the target step', () => {
  it(
    `WP-923 AC5 REQ-WEB-023 any function on any offered edge or field compiles, round-trips and keeps every other step (${dragRuns} cases)`,
    async () => {
      const tally = { wrapped: 0, counters: 0, edges: 0, variables: 0 };
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.constantFrom(...PALETTE_ITEMS), { minLength: 1, maxLength: 6 }),
          fc.nat(PALETTE.length - 1),
          fc.nat(),
          async (picks, pickFn, pickTarget) => {
            const source = script(picks.map((i) => PALETTE_MENU[i] as string[]));
            const graph = parseMapping(source);
            if (isParseFailure(graph)) throw new Error(graph.reason);
            const fn = PALETTE[pickFn] as WrapSpec;
            let edited: MappingGraph;
            let at: StepPath;
            let field: string | undefined;
            if (fn.fn === 'counters.next') {
              // Dropped on an output field only: it becomes (replaces) the field's value.
              const fields = mappedFields(graph);
              const t = fields[pickTarget % fields.length] as (typeof fields)[number];
              const scope = t.at.slice(0, -1);
              const value = buildValue(graph, { scope, value: { kind: 'call', fn } });
              if (isEditFailure(value as never)) throw new Error('no counter value');
              const result = addWrite(graph, {
                scope,
                to: { path: t.path, field: t.field },
                value: value as Expr,
                write: t.at,
                mode: 'replace',
              });
              if (isEditFailure(result)) throw new Error(`refused: ${result.reason}`);
              edited = result;
              at = t.at;
              field = t.field;
              tally.counters += 1;
            } else {
              // Only the targets the canvas offers as allowed: those wrapInput accepts.
              const offered = paletteTargets(graph).filter(
                (t) => !isEditFailure(wrapInput(graph, { ...t, fn: fn.fn }) as never),
              );
              const t = offered[pickTarget % offered.length] as PaletteTarget;
              const result = wrapValue(graph, { ...t, fn });
              if (isEditFailure(result))
                throw new Error(`an offered drop was refused: ${result.reason}`);
              edited = result;
              at = t.at;
              field = t.field;
              if (t.source.length > 0) tally.edges += 1;
              if (t.field === undefined) tally.variables += 1;
            }
            const printed = printMapping(edited, { original: source });
            const compiled = await compileMapping({
              entry: { path: 'mapping.ts', source: printed },
            });
            expect(compiled.ok, printed).toBe(true);
            const again = parseMapping(printed);
            if (isParseFailure(again)) {
              throw new Error(`the printed script does not parse: ${again.reason}`);
            }
            expect(withoutSpans(again)).toEqual(withoutSpans(edited));
            expect(cut(printed, stepAt(again, at))).toBe(cut(source, stepAt(graph, at)));
            expect(listSteps(again).map((s) => s.at.join('.'))).toEqual(
              listSteps(graph).map((s) => s.at.join('.')),
            );
            // Inside the target step only the target field (or the variable's value) changed:
            // the step's other fields, its record path and its kind are as they were.
            expect(withoutTarget(stepAt(again, at), field)).toEqual(
              withoutTarget(stepAt(graph, at), field),
            );
            tally.wrapped += 1;
          },
        ),
        { numRuns: dragRuns, ...replay },
      );
      expect(tally.wrapped).toBe(dragRuns);
      expect(tally.edges).toBeGreaterThan(0);
    },
    Math.max(300_000, dragRuns * 300),
  );
});

// WP-922b: at the shared shard's case count the generator must reach a field in a loop, a variable
// and a combine on every seed, or the guards above fail at random (main run 53050515356). Larger
// counts only add cases, so it always samples the shard's 60, also in the property jobs. A seed
// stops at its first case of each kind, and only a case that asks for a missing kind is planned.
const SHARD_RUNS = 60;
describe('WP-922b AC5 the drop generator reaches every kind of case on any seed', () => {
  it(`WP-922b AC5 REQ-WEB-024 every ${SHARD_RUNS}-case run reaches a loop, a variable and a combine (200 seeds)`, async () => {
    const short: number[] = [];
    for (let seed = 1; seed <= 200; seed++) {
      const kinds = { inLoop: false, variable: false, combined: false };
      for (const c of await fc.sample(dropCase, { numRuns: SHARD_RUNS, seed })) {
        const asksLoop = !kinds.inLoop && c.inLoop;
        const asksVariable = !kinds.variable && DROPS[c.pickDrop]?.kind === 'variable';
        const asksCombine = !kinds.combined && CHOICES[c.pickChoice]?.mode === 'combine';
        if (!asksLoop && !asksVariable && !asksCombine) continue;
        const plan = planDrop(c);
        if (plan.scope.length > 0) kinds.inLoop = true;
        if (plan.drop.kind === 'variable') kinds.variable = true;
        if (plan.choice.mode === 'combine') kinds.combined = true;
        if (kinds.inLoop && kinds.variable && kinds.combined) break;
      }
      if (!(kinds.inLoop && kinds.variable && kinds.combined)) short.push(seed);
    }
    expect(short, 'seeds whose cases miss a kind').toEqual([]);
  }, 120_000);
});

// WP-924 AC3 (REQ-WEB-025, Q-1170): the layout block never changes compilation or behaviour. Over
// the generated scripts, a random block (valid, malformed, hand-edited, a second block, a wrong
// version, or one before the export) is added: the script compiles exactly when it compiles
// without the block, runs on the generated input give equal outputs and errors, and the compiled
// bundle holds no part of the block. Each case compiles twice and runs twice in the sandbox, like
// the WP-921 property: 60 cases in the shared test shard, SPUR_PROPERTY_RUNS (1,000 in the
// property job, 100,000 nightly) else.

/** A block for a script, of the kind `pick` chooses, and the script with it. */
function withLayoutBlock(source: string, pick: number, x: number): { text: string; block: string } {
  const keys = Array.from({ length: (pick % 4) + 1 }, (_, i) =>
    nodeKey({ kind: 'read', identity: { name: `n${i}` } }),
  );
  const positions = Object.fromEntries(keys.map((k, i) => [k, { x: x + i, y: -x }]));
  const good = printLayoutBlock(positions, keys);
  const blocks = [
    good,
    '/* spur-layout v1 {"nodes": */',
    good.replace(/\[(-?\d+),/, '[1$1,'),
    good.replace('v1', 'v2'),
    `${good}\n${good}`,
    `/* spur-layout v1 ${'{'.repeat(Math.abs(x) % 7)} */`,
  ];
  const block = blocks[pick % (blocks.length + 1)];
  if (block === undefined) {
    // One before the export, left as a comment in the preamble.
    return { text: source.replace('export default', `${good}\nexport default`), block: good };
  }
  return { text: `${source}${block}\n`, block };
}

describe('WP-924 AC3 the layout block never changes compilation or behaviour', () => {
  it(
    `WP-924 AC3 REQ-WEB-025 Q-1170 a script with any block compiles and runs as without it (${dragRuns} cases)`,
    async () => {
      await fc.assert(
        fc.asyncProperty(
          mappingScript,
          mappingInput,
          fc.nat(),
          fc.integer({ min: -9999, max: 9999 }),
          async (source, input, pick, x) => {
            const { text, block } = withLayoutBlock(source, pick, x);
            expect(await behaviour(text, input)).toEqual(await behaviour(source, input));
            const compiled = await compileMapping({ entry: { path: 'mapping.ts', source: text } });
            if (!compiled.ok) return;
            expect(compiled.compiledJs).not.toContain('spur-layout');
            for (const part of block.match(/[0-9a-f]{8,}/g) ?? []) {
              expect(compiled.compiledJs).not.toContain(part);
            }
          },
        ),
        { numRuns: dragRuns, ...replay },
      );
    },
    Math.max(300_000, dragRuns * 300),
  );
});
