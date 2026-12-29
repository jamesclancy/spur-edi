import type { ScriptInput } from '@spur/ports';
import { scriptInput } from '@spur/ports/contract';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { isParseFailure, printMapping } from '../src/index.ts';
import { parseMapping } from '../src/parse.ts';
import { generatedScript, mappingInput, mappingScript } from './generate.ts';
import { behaviour, closeSandbox, readRepoFile, withoutSpans } from './helpers.ts';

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
