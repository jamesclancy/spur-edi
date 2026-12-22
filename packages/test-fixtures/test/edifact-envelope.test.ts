import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tokenizeEdifact } from '@spur/edi-core';
import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import { GOLDEN_FILES, listGoldenCases } from '../src/index.ts';

// WP-117 AC3: the compact envelope store gives every EDIFACT golden input the same interchanges,
// groups and message boundaries as before it. The stored expected trees were recorded before the
// store existed; `messages` is checked against the documents of their interchanges, since every
// golden input is an interchange.
const sample = readFileSync(
  new URL('../../grammar-packs/samples/edifact/ORDERS_D96A.sample.yaml', import.meta.url),
  'utf8',
);
const grammar = loadGrammar(
  'edifact/ORDERS_D96A@1',
  grammarSource([parseGrammar(sample, 'yaml')]),
).compiled;

interface StoredTree {
  readonly interchanges: readonly { readonly documents: readonly unknown[] }[];
}

describe('REQ-GRM-007 WP-117 envelope details of every EDIFACT golden input', () => {
  for (const goldenCase of listGoldenCases('edifact')) {
    it(`REQ-GRM-006 REQ-GRM-007 edifact/${goldenCase.name} keeps interchanges and messages`, () => {
      const stored = JSON.parse(
        readFileSync(join(goldenCase.dir, GOLDEN_FILES.tree), 'utf8'),
      ) as StoredTree;
      const result = tokenizeEdifact(goldenCase.input, grammar);
      // Deep-equal as values, record tokens of headers and trailers included, and as JSON.
      expect(result.interchanges).toEqual(stored.interchanges);
      expect(JSON.parse(JSON.stringify(result.interchanges))).toEqual(stored.interchanges);
      expect(result.messages).toEqual(stored.interchanges.flatMap((ic) => ic.documents));
    });
  }
});
