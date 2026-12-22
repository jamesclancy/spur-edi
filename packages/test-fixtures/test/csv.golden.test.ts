import { readFileSync } from 'node:fs';
import {
  CodecRegistry,
  csvCodec,
  hasErrors,
  parseDocument,
  serializeDocument,
  treeEquals,
} from '@spur/edi-core';
import {
  type EffectiveGrammar,
  type GrammarDocument,
  grammarSource,
  loadGrammar,
  parseGrammar,
} from '@spur/grammar';
import { expect } from 'vitest';
import { runGoldenCases } from '../src/index.ts';
import { checkedIssues, validateFields } from './pipeline.ts';

// Golden suite for the CSV codec (WP-104, section 17 Golden). `order-*` cases use the ACME CSV
// order sample grammar (WP-006) with the syntax changes below; `items-*` cases use an invented
// single-record grammar without a record id column.
const sample = parseGrammar(
  readFileSync(
    new URL('../../grammar-packs/samples/csv/acme_order_v1.sample.yaml', import.meta.url),
    'utf8',
  ),
  'yaml',
);

const items: GrammarDocument = {
  grammar: 1,
  editype: 'csv',
  messageType: 'acme_items_v1',
  version: 1,
  extends: null,
  syntax: { charset: 'UTF-8', delimiter: ',', quote: '"', header: true, decimalMark: '.' },
  structure: [{ record: 'ITEM', min: 0, max: 99999 }],
  records: {
    ITEM: {
      fields: [
        { id: 'sku', type: 'AN', max: 20, req: true },
        { id: 'description', type: 'AN', max: 70 },
        { id: 'quantity', type: 'N', decimals: 0, max: 6 },
        { id: 'price', type: 'R', decimals: 2, max: 12 },
      ],
    },
  },
};

function load(doc: GrammarDocument, syntax: GrammarDocument['syntax'] = {}): EffectiveGrammar {
  const changed = { ...doc, syntax: { ...doc.syntax, ...syntax } };
  return loadGrammar(`csv/${doc.messageType}@1`, grammarSource([changed])).compiled;
}

/** Syntax changes by case; cases not listed use the grammar as it is. */
const GRAMMARS: Record<string, EffectiveGrammar> = {
  'order-header': load(sample, { header: true }),
  'order-latin1': load(sample, { charset: 'ISO-8859-1' }),
  'order-semicolon': load(sample, { delimiter: ';', quote: "'" }),
  'items-no-header': load(items, { header: false }),
};
const orderGrammar = load(sample);
const itemsGrammar = load(items);

/** Cases whose input is already canonical, so output must be byte-equal (REQ-GRM-006). */
const CANONICAL = new Set([
  'items-header',
  'items-no-header',
  'order-canonical',
  'order-header',
  'order-latin1',
  'order-quoted',
  'order-semicolon',
]);

const registry = new CodecRegistry().register(csvCodec);

runGoldenCases('csv', (input, goldenCase) => {
  const grammar =
    GRAMMARS[goldenCase.name] ??
    (goldenCase.name.startsWith('items-') ? itemsGrammar : orderGrammar);
  const parsed = parseDocument(input, grammar, { registry, validateFields });
  const written = serializeDocument(parsed.tree, grammar, { registry });
  if (!hasErrors(parsed.issues)) {
    // AC5: semantically equal after parse and serialize; byte-equal for canonical input.
    const again = parseDocument(written.bytes, grammar, { registry, validateFields });
    expect(again.issues).toEqual([]);
    expect(treeEquals(again.tree, parsed.tree)).toBe(true);
  }
  if (CANONICAL.has(goldenCase.name)) expect(Buffer.from(written.bytes).equals(input)).toBe(true);
  return {
    tree: parsed.tree,
    output: written.bytes,
    issues: checkedIssues([...parsed.issues, ...written.issues]),
  };
});
