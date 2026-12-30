// Q-1095: the EDIFACT benchmark grammar comes from a locally generated D.96A pack when one is
// present, else from the invented EDIFACT_ORDERS grammar. Invented packs only, no UNECE text.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { grammarSource, loadGrammar } from '@spur/grammar';
import { afterAll, describe, expect, it } from 'vitest';
import { generateInput } from '../src/generate.ts';
import { EDIFACT_ORDERS, EDIFACT_PACKS_ENV, edifactGrammarSource } from '../src/grammars.ts';
import { runOperation } from '../src/operations.ts';

const root = mkdtempSync(join(tmpdir(), 'spur-codec-bench-q1095-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('EDIFACT benchmark grammar (Q-1095)', () => {
  it('Q-1095 a generated D96A ORDERS grammar under SPUR_EDIFACT_PACKS is used when present', () => {
    const absent = edifactGrammarSource({ [EDIFACT_PACKS_ENV]: root });
    // Only a pack generated on this machine into grammar-packs could be found here.
    if (absent.kind === 'generated') expect(absent.file).not.toContain(root);
    mkdirSync(join(root, 'D96A'));
    const file = join(root, 'D96A', 'ORDERS_D96A.json');
    writeFileSync(file, '{}');
    const found = edifactGrammarSource({ [EDIFACT_PACKS_ENV]: root });
    expect(found.kind).toBe('generated');
    if (absent.kind === 'invented') expect(found).toEqual({ kind: 'generated', file });
    expect(edifactGrammarSource({ [EDIFACT_PACKS_ENV]: '' })).toEqual(absent);
  });

  it('Q-1095 the invented order grammar parses the generated input without issues', () => {
    const grammar = loadGrammar(
      'edifact/bench_orders_v1@1',
      grammarSource([EDIFACT_ORDERS]),
    ).compiled;
    for (const profile of ['orders', 'bulk'] as const) {
      const input = generateInput('edifact', { seed: 7, bytes: 40_000, profile });
      const result = runOperation({
        codec: 'edifact',
        operation: 'parse',
        grammar,
        input: input.bytes,
      });
      expect(result, profile).toMatchObject({ documents: input.documents, issues: 0 });
    }
  });
});
