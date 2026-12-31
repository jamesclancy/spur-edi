// WP-907: the mapping cookbook. Every recipe in docs/guide/mappings/recipes is a real mapping:
// it type-checks against the public SDK types, its test cases pass in the test bench (WP-205),
// and its page shows its code unchanged, so the cookbook cannot drift from the SDK.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  listRecipes,
  MAPPINGS_DIR,
  pageCodeProblems,
  type Recipe,
  RUNTIME_LIMITS,
  readRecipe,
  routingOf,
  runHookCase,
  runRecipe,
  sampleGrammars,
  typeCheckRecipes,
} from './recipes/recipe.ts';

/** Deliverable 2: one recipe per common mapping task. */
const EXPECTED_RECIPES = [
  'chaining',
  'code-lists',
  'counters',
  'dates-and-decimals',
  'header-and-lines',
  'lib-and-hooks',
  'required-and-defaults',
  'skip-and-fail',
  'split-by-partner',
  'state-store',
];

const recipes: Recipe[] = listRecipes().map(readRecipe);
const page = (r: Recipe) => readFileSync(join(r.dir, 'index.md'), 'utf8');
const BENCH_TIMEOUT_MS = 60_000;

describe('WP-907 mapping cookbook', () => {
  it('WP-907 AC3 each recipe of deliverable 2 exists with a passing and an edge case', () => {
    expect(recipes.map((r) => r.name)).toEqual(EXPECTED_RECIPES);
    for (const r of recipes) {
      expect(r.cases.length, r.name).toBeGreaterThanOrEqual(2);
      // A passing case produces documents the case checks; the edge case is another input.
      expect(
        r.cases.some((c) => c.expected !== null || c.routing !== null),
        r.name,
      ).toBe(true);
    }
  });

  it(
    'WP-907 AC1 REQ-SCR-001 every recipe type-checks strictly against packages/mapping-sdk/index.d.ts',
    () => {
      expect(typeCheckRecipes(recipes)).toEqual([]);
    },
    BENCH_TIMEOUT_MS,
  );

  it(
    'WP-907 AC1 the type check fails a recipe that misuses the SDK',
    () => {
      const r = recipes.find((x) => x.name === 'header-and-lines') as Recipe;
      const bad = r.source.replace('ctx.newDoc()', 'ctx.newDoc(42)');
      expect(bad).not.toBe(r.source);
      const errors = typeCheckRecipes([r], new Map([[join(r.dir, 'mapping.ts'), bad]]));
      expect(errors).toEqual([expect.stringMatching(/^header-and-lines\/mapping\.ts:\d+ TS2345 /)]);
    },
    BENCH_TIMEOUT_MS,
  );

  for (const name of EXPECTED_RECIPES) {
    it(
      `WP-907 AC1 REQ-SCR-011 recipe ${name}: every test case passes in the test bench`,
      async () => {
        const r = recipes.find((x) => x.name === name);
        expect(r, name).toBeDefined();
        const report = await runRecipe(r as Recipe);
        expect(report.compileErrors).toEqual([]);
        const failures = report.cases
          .filter((c) => !c.passed)
          .map((c) => ({ case: c.name, diff: c.diff, error: c.error }));
        expect(failures).toEqual([]);
        expect(report.passed).toBe((r as Recipe).cases.length);
        expect(report.warnings).toEqual([]);
      },
      BENCH_TIMEOUT_MS,
    );
  }

  it(
    'WP-907 AC1 REQ-PRT-002 REQ-PRT-003 cases with routing.json produce that partner, reference and chain',
    async () => {
      const checked: string[] = [];
      for (const r of recipes) {
        for (const c of r.cases) {
          if (c.routing === null) continue;
          const actual = await routingOf(r, c);
          if (c.routing.documents !== undefined) {
            expect(actual.documents, `${r.name}/${c.name}`).toEqual(c.routing.documents);
          }
          if (c.routing.chained !== undefined) {
            expect(actual.chained, `${r.name}/${c.name}`).toEqual(c.routing.chained);
          }
          checked.push(`${r.name}/${c.name}`);
        }
      }
      expect(checked).toEqual(
        expect.arrayContaining(['chaining/to-erp', 'split-by-partner/two-buyers']),
      );
    },
    BENCH_TIMEOUT_MS,
  );

  it(
    'WP-907 AC1 REQ-SCR-012 every hook script returns what each of its cases expects',
    async () => {
      const hooks = recipes.flatMap((r) => r.hooks.map((h) => ({ r, h })));
      expect(hooks.map(({ h }) => h.spec.kind).sort()).toEqual(['outboundFilename', 'routeFilter']);
      for (const { r, h } of hooks) {
        for (const c of h.spec.cases) {
          expect(await runHookCase(r, h, c), `${h.name} ${c.name}`).toEqual(c.expect);
        }
      }
    },
    BENCH_TIMEOUT_MS,
  );

  it('WP-907 AC2 the code on each recipe page is the recipe file, unchanged', () => {
    for (const r of recipes) expect(pageCodeProblems(page(r), r.tsFiles), r.name).toEqual([]);
  });

  it('WP-907 AC2 editing the page or the file without the other fails the check', () => {
    const files = new Map([['mapping.ts', 'const a = 1;\n']]);
    const md = '# R\n\n```ts file=mapping.ts\nconst a = 1;\n```\n';
    expect(pageCodeProblems(md, files)).toEqual([]);
    expect(pageCodeProblems(md.replace('a = 1', 'a = 2'), files)).toEqual([
      'mapping.ts: the page shows other code than the file',
    ]);
    expect(pageCodeProblems(md, new Map([['mapping.ts', 'const a = 2;\n']]))).toEqual([
      'mapping.ts: the page shows other code than the file',
    ]);
    expect(pageCodeProblems('# R\n', files)).toEqual(['mapping.ts: not shown on the page']);
    expect(pageCodeProblems(md.replace('file=mapping.ts', 'file=lib/x.ts'), files)).toEqual([
      'mapping.ts: not shown on the page',
      'lib/x.ts: shown on the page but not a file of the recipe',
    ]);
  });

  it('WP-907 AC4 recipes use only invented grammars: no X12 or EDIFACT, samples marked original', () => {
    const original = new Map(
      sampleGrammars().map((s) => [`${s.doc.editype}/${s.doc.messageType}`, s.source]),
    );
    for (const r of recipes) {
      const own = new Set(r.grammars.map((g) => `${g.editype}/${g.messageType}`));
      for (const g of r.grammars) {
        expect(['x12', 'edifact'], `${r.name} grammar ${g.messageType}`).not.toContain(g.editype);
        expect(g.description ?? '', `${r.name} grammar ${g.messageType}`).toMatch(/invented/i);
      }
      const refs = [r.from, r.to, ...r.hooks.flatMap((h) => h.spec.document ?? [])];
      for (const ref of refs) {
        const key = `${ref.editype}/${ref.messageType}`;
        expect(['x12', 'edifact'], `${r.name} uses ${key}`).not.toContain(ref.editype);
        if (!own.has(key)) expect(original.get(key), `${r.name} uses ${key}`).toMatch(/^original/);
      }
    }
  });
});

describe('WP-907 mappings index page', () => {
  const index = readFileSync(join(MAPPINGS_DIR, 'index.md'), 'utf8');

  /** `64 MB`, `5 seconds`, `10,000` as bytes, milliseconds or a count. */
  const limitValue = (text: string): number => {
    const m = /^([\d,]+)\s*(MB|KB|seconds?)?$/.exec(text.trim());
    if (m === null) throw new Error(`cannot read the limit "${text}"`);
    const n = Number((m[1] as string).replace(/,/g, ''));
    const unit = m[2];
    if (unit === 'MB') return n * 1024 * 1024;
    if (unit === 'KB') return n * 1024;
    if (unit?.startsWith('second')) return n * 1000;
    return n;
  };

  /** Rows of the limits table: `| <limit> | <value> | <error> |` with a `{key}` in the first cell. */
  const limitRows = (): Map<string, number> => {
    const rows = new Map<string, number>();
    for (const line of index.split('\n')) {
      const m = /^\|[^|]*\(`(\w+)`\)[^|]*\|([^|]+)\|/.exec(line);
      if (m !== null) rows.set(m[1] as string, limitValue(m[2] as string));
    }
    return rows;
  };

  it('WP-907 AC5 REQ-SCR-003 the limits table states the runtime constants', () => {
    expect(Object.fromEntries(limitRows())).toEqual(RUNTIME_LIMITS);
  });

  it('WP-907 AC5 the index page links to every recipe page and the visual page', () => {
    for (const name of EXPECTED_RECIPES) expect(index).toContain(`(recipes/${name}/index.md)`);
    expect(index).toContain('(visual.md)');
  });
});
