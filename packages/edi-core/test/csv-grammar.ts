// Loads the ACME CSV order sample grammar (WP-006) through Vite's import.meta.glob, plus a
// single-record CSV grammar for files without a record id column.
import {
  type EffectiveGrammar,
  GrammarCache,
  type GrammarDocument,
  grammarSource,
  loadGrammar,
  parseGrammar,
} from '@spur/grammar';

const files = import.meta.glob('../../grammar-packs/samples/csv/acme_order_v1.sample.yaml', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export const csvOrderDoc: GrammarDocument = parseGrammar(Object.values(files)[0] ?? '', 'yaml');

/** Invented single-record item list: no record id column. */
export const csvItemsDoc: GrammarDocument = {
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

const cache = new GrammarCache();

function load(doc: GrammarDocument, change?: (doc: GrammarDocument) => GrammarDocument) {
  const changed = change === undefined ? doc : change(structuredClone(doc));
  return loadGrammar(`csv/${changed.messageType}@1`, grammarSource([changed]), cache).compiled;
}

/** The ACME CSV order sample, optionally changed. */
export function csvOrderGrammar(
  change?: (doc: GrammarDocument) => GrammarDocument,
): EffectiveGrammar {
  return load(csvOrderDoc, change);
}

/** The single-record item grammar, optionally changed. */
export function csvItemsGrammar(
  change?: (doc: GrammarDocument) => GrammarDocument,
): EffectiveGrammar {
  return load(csvItemsDoc, change);
}
