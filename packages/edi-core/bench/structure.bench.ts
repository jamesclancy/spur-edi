// Section 18 "linear matching benchmark" (REQ-GRM-003, AC5): records per second through the
// structure automaton for 1,000, 10,000 and 200,000 order lines. Run with `pnpm --filter @spur/edi-core bench`.
import { describe, expect, test } from 'vitest';
import { type RecordToken, TreeBuilder } from '../src/index.ts';
import { orderLines, ordersGrammar } from '../test/grammar.ts';

const grammar = ordersGrammar();

describe('TreeBuilder matching', () => {
  for (const lines of [1_000, 10_000, 200_000]) {
    test(`REQ-GRM-003 records per second for ${lines} order lines`, async ({ annotate, bench }) => {
      const tokens: RecordToken[] = [...orderLines(lines)];
      const result = await bench(`${lines} order lines`, () => {
        const builder = new TreeBuilder(grammar);
        for (const token of tokens) builder.push(token);
        builder.finish();
      }).run();
      const perSecond = Math.round(result.throughput.mean * tokens.length);
      expect(perSecond).toBeGreaterThan(0);
      await annotate(`${tokens.length} records, ${perSecond} records/s`);
    });
  }
});
