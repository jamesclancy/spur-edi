import { DEFAULT_SCRIPT_LIMITS, fakeScriptHost, mapping, scriptInput } from '@spur/ports/contract';
import { describe, expect, it } from 'vitest';
import { createQuickJsRuntime } from '../../src/index.ts';
import { compileBundle } from '../sandbox-helpers.ts';

// SPEC-Q-247, REQ-SCR-009: a document's outcome must not depend on what the session ran before
// it. The worker restores its instance's memory to the state it had after start-up before every
// run, so grown pages and a fragmented heap from an earlier run never count against the next one.

const MIB = 1024 * 1024;
const limits = { ...DEFAULT_SCRIPT_LIMITS, memoryBytes: 16 * MIB, cpuMillis: 30_000 };

/**
 * Records that fit a fresh 16 MB instance (measured: 7,000 still fit, 8,000 do not). Before the
 * fix, the same 6,000-record document failed with MAPPING_MEMORY on a later run of one session.
 */
const LARGE_LINES = 6_000;

/** Output records with long fields: most of a 16 MB heap at `LARGE_LINES`. */
const records = (lines: number) =>
  mapping(`    const out = ctx.newDoc();
    for (let i = 0; i < ${lines}; i++) {
      out.add('lines').add('line', { n: String(i), item: 'ITEM-' + i + '-' + 'x'.repeat(40) });
    }
    return out;`);

describe('SPEC-Q-247 REQ-SCR-009 memory outcome is independent of session history', () => {
  it('the same large document maps the same way on every run of one session', async () => {
    const bundle = await compileBundle(records(LARGE_LINES));
    const session = await createQuickJsRuntime().open(limits);
    try {
      const outcomes: string[] = [];
      const outputs: string[] = [];
      for (let i = 0; i < 6; i++) {
        const result = await session.run(bundle, scriptInput(), fakeScriptHost());
        outcomes.push(result.outcome.kind === 'error' ? result.outcome.code : result.outcome.kind);
        outputs.push(JSON.stringify(result.outputs));
      }
      expect(outcomes).toEqual(Array(6).fill('ok'));
      expect(new Set(outputs).size).toBe(1);
    } finally {
      await session.close();
    }
  }, 120_000);

  it('a document over the limit fails every time, and the large one still maps after it', async () => {
    const large = await compileBundle(records(LARGE_LINES));
    const over = await compileBundle(records(LARGE_LINES * 4));
    const session = await createQuickJsRuntime().open(limits);
    try {
      const seen: string[] = [];
      for (const bundle of [over, large, over, over, large, large]) {
        const { outcome } = await session.run(bundle, scriptInput(), fakeScriptHost());
        seen.push(outcome.kind === 'error' ? outcome.code : outcome.kind);
      }
      expect(seen).toEqual([
        'MAPPING_MEMORY',
        'ok',
        'MAPPING_MEMORY',
        'MAPPING_MEMORY',
        'ok',
        'ok',
      ]);
    } finally {
      await session.close();
    }
  }, 120_000);
});
