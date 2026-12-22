// The grammar each codec is benchmarked with. EDIFACT uses the generated UN/EDIFACT D.96A ORDERS
// grammar (WP-111) and X12 the invented ZZ_DEMO_ORDER set (WP-006), so the G1 numbers come from
// realistic structures. CSV and fixed width use invented item lists with wide records, so a 50 MB
// file stays inside the tree contract's node bound in one tokenize (REQ-GRM-005 at NFR-06); JSON
// and XML use the WP-006 order samples with their line count limits raised.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  type EffectiveGrammar,
  type GrammarDocument,
  grammarSource,
  loadGrammar,
  parseGrammar,
} from '@spur/grammar';
import type { Codec } from './schema.ts';

const require = createRequire(import.meta.url);

/** A file of the grammar packs package. */
function pack(path: string): string {
  return readFileSync(require.resolve(`@spur/grammar-packs/${path}`), 'utf8');
}

const strictness = { unknownRecord: 'error', length: 'error', mandatory: 'error', codes: 'warn' };

/** Invented CSV item list: a header row, then one ITEM row of about 150 bytes per item. */
export const CSV_ITEMS: GrammarDocument = {
  grammar: 1,
  editype: 'csv',
  messageType: 'bench_items_v1',
  version: 1,
  extends: null,
  title: 'Benchmark item list (CSV)',
  syntax: {
    charset: 'UTF-8',
    delimiter: ',',
    quote: '"',
    header: true,
    decimalMark: '.',
    strictness,
  } as GrammarDocument['syntax'],
  structure: [{ record: 'ITEM', min: 1, max: 9_999_999 }],
  records: {
    ITEM: {
      fields: [
        { id: 'lineNumber', type: 'N', decimals: 0, max: 8, req: true },
        { id: 'sku', type: 'AN', max: 20, req: true },
        { id: 'description', type: 'AN', max: 100 },
        { id: 'quantity', type: 'R', max: 12, req: true },
        { id: 'price', type: 'R', max: 12 },
        { id: 'deliveryDate', type: 'DT', format: 'CCYYMMDD' },
      ],
    },
  },
};

/** The width of one fixed-width ITEM record, line break excluded. */
export const FIXED_ITEM_WIDTH = 161;

/** Invented fixed-width item list: one HDR record, then ITM records of FIXED_ITEM_WIDTH bytes. */
export const FIXED_ITEMS: GrammarDocument = {
  grammar: 1,
  editype: 'fixed',
  messageType: 'bench_items_v1',
  version: 1,
  extends: null,
  title: 'Benchmark item list (fixed width)',
  syntax: {
    charset: 'ISO-8859-1',
    recordId: { start: 1, length: 3 },
    decimalMark: '.',
    strictness,
  } as GrammarDocument['syntax'],
  structure: [
    { record: 'HDR', min: 1, max: 1 },
    { record: 'ITM', min: 1, max: 9_999_999 },
  ],
  records: {
    HDR: {
      recordId: 'HDR',
      fields: [
        { id: 'recordType', type: 'ID', start: 1, length: 3, req: true },
        { id: 'listId', type: 'AN', start: 4, length: 20, pad: ' ', align: 'left', req: true },
        { id: 'listDate', type: 'DT', format: 'CCYYMMDD', start: 24, length: 8, req: true },
      ],
    },
    ITM: {
      recordId: 'ITM',
      fields: [
        { id: 'recordType', type: 'ID', start: 1, length: 3, req: true },
        {
          id: 'lineNumber',
          type: 'N',
          decimals: 0,
          start: 4,
          length: 8,
          pad: '0',
          align: 'right',
          req: true,
        },
        { id: 'sku', type: 'AN', start: 12, length: 20, pad: ' ', align: 'left', req: true },
        { id: 'description', type: 'AN', start: 32, length: 100, pad: ' ', align: 'left' },
        {
          id: 'quantity',
          type: 'N',
          decimals: 0,
          start: 132,
          length: 10,
          pad: '0',
          align: 'right',
          req: true,
        },
        { id: 'price', type: 'AN', start: 142, length: 12, pad: ' ', align: 'right' },
        { id: 'deliveryDate', type: 'DT', format: 'CCYYMMDD', start: 154, length: 8 },
      ],
    },
  },
} as GrammarDocument;

/** `doc` with every structure `max` raised to at least `max`, so long inputs stay in bounds. */
function raiseMax(doc: GrammarDocument, max: number): GrammarDocument {
  const raise = (nodes: NonNullable<GrammarDocument['structure']>): typeof nodes =>
    nodes.map((node) =>
      'children' in node && node.children !== undefined
        ? { ...node, max: Math.max(node.max ?? 1, max), children: raise(node.children) }
        : node,
    );
  return { ...doc, structure: raise(doc.structure ?? []) };
}

const documents: Record<Codec, () => GrammarDocument> = {
  edifact: () => JSON.parse(pack('edifact/D96A/ORDERS_D96A.json')) as GrammarDocument,
  x12: () => parseGrammar(pack('samples/x12/ZZ_DEMO_ORDER.sample.yaml'), 'yaml'),
  csv: () => CSV_ITEMS,
  fixed: () => FIXED_ITEMS,
  json: () =>
    raiseMax(parseGrammar(pack('samples/json/acme_order_v1.sample.json'), 'json'), 9_999_999),
  xml: () =>
    raiseMax(parseGrammar(pack('samples/xml/acme_order_v1.sample.yaml'), 'yaml'), 9_999_999),
};

const loaded = new Map<Codec, EffectiveGrammar>();

/** The compiled grammar codec `codec` is benchmarked with. */
export function benchGrammar(codec: Codec): EffectiveGrammar {
  let grammar = loaded.get(codec);
  if (grammar === undefined) {
    const doc = documents[codec]();
    grammar = loadGrammar(
      `${doc.editype}/${doc.messageType}@${doc.version}`,
      grammarSource([doc]),
    ).compiled;
    loaded.set(codec, grammar);
  }
  return grammar;
}
