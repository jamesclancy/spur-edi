import { MAX_SIDE_EFFECT_ITEMS } from '@spur/domain';
import type { ScriptBundle, ScriptSession } from '@spur/ports';
import { DEFAULT_SCRIPT_LIMITS, fakeScriptHost, mapping, scriptInput } from '@spur/ports/contract';
import { compileMapping, createQuickJsRuntime } from '@spur/script-runtime';
import { afterAll, describe, expect, it } from 'vitest';
import { ChainEffects } from '../../src/translate/chain.ts';
import type { ScriptReads } from '../../src/translate/reads.ts';

// WP-202b AC3: the sandbox counts a run's side-effect items as ChainEffects.items counts the
// commit (Q-271). Each row runs the same side effects through both: the real sandbox decides ok
// or MAPPING_LIMIT, and ChainEffects counts what an ok run returns.

let session: ScriptSession | undefined;
afterAll(async () => {
  await session?.close();
});

async function run(body: string) {
  const compiled = await compileMapping({
    entry: { path: 'mapping.ts', source: mapping(`    ${body}\n    return ctx.newDoc();`) },
  });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  const bundle: ScriptBundle = {
    kind: 'mapping',
    mappingVersionId: '0190a000-0000-7000-8000-0000000000b1',
    compiledJs: compiled.compiledJs,
    sourceMap: compiled.sourceMap,
    sdkVersion: compiled.sdkVersion,
    sourceHash: compiled.sourceHash,
  };
  session ??= await createQuickJsRuntime().open(DEFAULT_SCRIPT_LIMITS);
  return session.run(bundle, scriptInput(), fakeScriptHost({}));
}

/** Side effects of a row: distinct state keys, writes per key, calls per counter. */
interface Row {
  keys: number;
  writesPerKey: number;
  deletes: number;
  calls: number[];
}

const source = ({ keys, writesPerKey, deletes, calls }: Row) =>
  [
    `for (let w = 0; w < ${writesPerKey}; w++) for (let i = 0; i < ${keys}; i++) ctx.state.set('ns', 'k' + i, w);`,
    `for (let i = 0; i < ${deletes}; i++) { ctx.state.set('ns', 'd' + i, 1); ctx.state.delete('ns', 'd' + i); }`,
    ...calls.map((n, c) => `for (let i = 0; i < ${n}; i++) ctx.counters.next('c${c}');`),
  ].join(' ');

/** The count the rule states: one per key, one per counter call, one per counter used. */
const expected = ({ keys, deletes, calls }: Row) =>
  keys + deletes + calls.reduce((a, n) => a + n, 0) + calls.filter((n) => n > 0).length;

const rows: Row[] = [
  { keys: 100, writesPerKey: 1, deletes: 0, calls: [] },
  { keys: 101, writesPerKey: 1, deletes: 0, calls: [] },
  { keys: 50, writesPerKey: 3, deletes: 0, calls: [49] },
  { keys: 50, writesPerKey: 3, deletes: 0, calls: [50] },
  { keys: 0, writesPerKey: 1, deletes: 0, calls: [50] },
  { keys: 0, writesPerKey: 1, deletes: 0, calls: [50, 50] },
  { keys: 30, writesPerKey: 2, deletes: 10, calls: [20, 20, 17] },
  { keys: 30, writesPerKey: 2, deletes: 10, calls: [20, 20, 18] },
  { keys: 0, writesPerKey: 1, deletes: 0, calls: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1] },
];

describe('WP-202b side-effect items: sandbox and ChainEffects agree', () => {
  it.each(rows.map((row) => [expected(row), row] as const))(
    'REQ-SCR-007 REQ-ENG-005 Q-271 AC3 a run of %i items is counted the same by both',
    async (items, row) => {
      const result = await run(source(row));
      if (items <= MAX_SIDE_EFFECT_ITEMS) {
        expect(result.outcome).toEqual({ kind: 'ok' });
        const effects = new ChainEffects({} as ScriptReads, 1_000);
        effects.add(result.sideEffects);
        expect(effects.items).toBe(items);
      } else {
        expect(result.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_LIMIT' });
        expect(result.sideEffects).toEqual({ counters: [], state: [] });
      }
    },
  );

  it('REQ-SCR-007 Q-271 AC3 the table holds both sides of the limit', () => {
    const counts = rows.map(expected);
    expect(counts).toContain(MAX_SIDE_EFFECT_ITEMS);
    expect(counts).toContain(MAX_SIDE_EFFECT_ITEMS + 1);
  });
});
