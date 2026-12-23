import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createCodecRegistry } from '@spur/edi-core';
import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { parseDocuments } from '@spur/script-runtime/test-bench';
import { describe, expect, it } from 'vitest';
import { generateOrders } from '../src/generate.ts';
import { Rng } from '../src/random.ts';

const require = createRequire(import.meta.url);
const grammar = loadGrammar(
  { editype: 'edifact', messageType: 'ORDERS_D96A' },
  grammarSource([
    parseGrammar(
      readFileSync(
        require.resolve('@spur/grammar-packs/samples/edifact/ORDERS_D96A.sample.yaml'),
        'utf8',
      ),
      'yaml',
    ),
  ]),
).compiled;

describe('WP-207 seeded ORDERS generator', () => {
  it('AC10 the same seed gives byte-identical input; another seed does not', () => {
    expect(generateOrders(207, 1_000)).toBe(generateOrders(207, 1_000));
    expect(generateOrders(208, 1_000)).not.toBe(generateOrders(207, 1_000));
  });

  it('Q-229 AC10 the message has the asked number of lines and parses without errors', () => {
    const text = generateOrders(207, 1_000);
    const parsed = parseDocuments(new TextEncoder().encode(text), grammar, {
      registry: createCodecRegistry(),
    });
    expect(parsed.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(parsed.trees).toHaveLength(1);
    expect(parsed.trees[0]?.c?.filter((n) => n.rec === 'SG25')).toHaveLength(1_000);
  });

  it('AC10 the generator is pinned: seed 207 gives the same bytes on every machine', () => {
    const text = generateOrders(207, 1_000);
    expect(text.length).toBe(38_725);
    expect(createHash('sha256').update(text).digest('hex')).toBe(
      '1856a06d9b7ac3cb3294478dade236bba54f92219167d13e8a113c949aafe068',
    );
  });

  it('AC10 Rng gives integers in range and the asked number of digits', () => {
    const rng = new Rng(9);
    for (let i = 0; i < 100; i++) expect(rng.int(3, 5)).toBeGreaterThanOrEqual(3);
    expect(rng.digits(7)).toMatch(/^\d{7}$/);
  });
});
