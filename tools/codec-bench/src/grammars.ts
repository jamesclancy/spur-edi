// The grammar each codec is benchmarked with. EDIFACT uses the UN/EDIFACT D.96A ORDERS grammar of
// a locally generated pack when one is present (WP-111; Q-1095: the pack is not shipped, see
// edifactGrammarSource), else an invented order grammar shaped like the generated input; X12 uses
// the invented ZZ_DEMO_ORDER set (WP-006), so the G1 numbers come from realistic structures. CSV and fixed width use invented item lists with wide records, so a 50 MB
// file stays inside the tree contract's node bound in one tokenize (REQ-GRM-005 at NFR-06); JSON
// and XML use the WP-006 order samples with their line count limits raised.
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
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

const an = (id: string, max: number, req = false) => ({ id, type: 'AN', max, ...(req && { req }) });
const composite = (id: string, parts: ReturnType<typeof an>[], req = false) => ({
  id,
  composite: parts,
  ...(req && { req }),
});
const texts = (prefix: string, count: number, max: number) =>
  Array.from({ length: count }, (_, i) => an(`${prefix}${i + 1}`, max));

/**
 * Invented EDIFACT order grammar for the segments generate.ts writes (Q-1095): the benchmark's
 * fallback when no generated D.96A pack is present. Field ids and titles are invented; segment
 * tags and positions follow the generated input.
 */
export const EDIFACT_ORDERS: GrammarDocument = {
  grammar: 1,
  editype: 'edifact',
  messageType: 'bench_orders_v1',
  version: 1,
  extends: null,
  title: 'Benchmark order (EDIFACT, invented)',
  syntax: {
    charset: 'UNOC',
    separators: { segment: "'", element: '+', component: ':', repetition: '*', release: '?' },
    decimalMark: '.',
    strictness,
  } as GrammarDocument['syntax'],
  envelope: { kind: 'edifact', documentStart: 'UNH', documentEnd: 'UNT' },
  structure: [
    { record: 'UNH', min: 1, max: 1 },
    { record: 'BGM', min: 1, max: 1 },
    { record: 'DTM', min: 1, max: 35 },
    { record: 'FTX', max: 99 },
    { group: 'refs', max: 99, children: [{ record: 'RFF', min: 1, max: 1 }] },
    {
      group: 'parties',
      max: 99,
      children: [
        { record: 'NAD', min: 1, max: 1 },
        {
          group: 'contacts',
          max: 5,
          children: [
            { record: 'CTA', min: 1, max: 1 },
            { record: 'COM', max: 5 },
          ],
        },
      ],
    },
    { group: 'currencies', max: 5, children: [{ record: 'CUX', min: 1, max: 1 }] },
    {
      group: 'lines',
      max: 9_999_999,
      children: [
        { record: 'LIN', min: 1, max: 1 },
        { record: 'PIA', max: 25 },
        { record: 'IMD', max: 99 },
        { record: 'QTY', max: 99 },
        { record: 'DTM', max: 35 },
        { record: 'FTX', max: 99 },
        { record: 'PRI', max: 25 },
      ],
    },
    { record: 'UNS', min: 1, max: 1 },
    { record: 'CNT', max: 10 },
    { record: 'UNT', min: 1, max: 1 },
  ],
  records: {
    UNH: {
      fields: [
        an('reference', 14, true),
        composite(
          'messageId',
          [
            an('type', 6, true),
            an('version', 3, true),
            an('release', 3, true),
            an('agency', 2, true),
          ],
          true,
        ),
      ],
    },
    BGM: {
      fields: [composite('document', [an('kind', 3)]), an('number', 35), an('function', 3)],
    },
    DTM: {
      fields: [composite('when', [an('kind', 3, true), an('value', 35), an('format', 3)], true)],
    },
    FTX: {
      fields: [
        an('subject', 3, true),
        an('function', 3),
        composite('reference', [an('code', 17)]),
        composite('text', texts('line', 5, 512)),
      ],
    },
    RFF: { fields: [composite('reference', [an('kind', 3, true), an('number', 35)], true)] },
    NAD: {
      fields: [
        an('role', 3, true),
        composite('party', [an('id', 35, true), an('list', 3), an('agency', 3)]),
        composite('address', texts('line', 5, 35)),
        composite('name', texts('line', 5, 35)),
        composite('street', texts('line', 4, 35)),
        an('city', 35),
        an('region', 9),
        an('postcode', 9),
        an('country', 3),
      ],
    },
    CTA: { fields: [an('function', 3), composite('contact', [an('id', 17), an('name', 35)])] },
    COM: { fields: [composite('channel', [an('number', 512, true), an('kind', 3, true)], true)] },
    CUX: {
      fields: [composite('currency', [an('usage', 3, true), an('code', 3), an('kind', 3)], true)],
    },
    LIN: {
      fields: [
        an('line', 6),
        an('action', 3),
        composite('item', [an('number', 35), an('kind', 3)]),
      ],
    },
    PIA: {
      fields: [
        an('function', 3, true),
        composite('item', [an('number', 35, true), an('kind', 3)], true),
      ],
    },
    IMD: {
      fields: [
        an('format', 3),
        an('characteristic', 3),
        composite('description', [
          an('code', 17),
          an('list', 3),
          an('agency', 3),
          ...texts('text', 2, 512),
        ]),
      ],
    },
    QTY: {
      fields: [
        composite('quantity', [an('kind', 3, true), an('value', 15, true), an('unit', 3)], true),
      ],
    },
    PRI: { fields: [composite('price', [an('kind', 3, true), an('amount', 15)], true)] },
    UNS: { fields: [an('section', 1, true)] },
    CNT: { fields: [composite('control', [an('kind', 3, true), an('value', 18, true)], true)] },
    UNT: { fields: [an('segments', 6, true), an('reference', 14, true)] },
  },
} as GrammarDocument;

/** The variable naming a folder of generated directory packs, one subfolder per release. */
export const EDIFACT_PACKS_ENV = 'SPUR_EDIFACT_PACKS';

/**
 * Where the EDIFACT benchmark grammar comes from: the ORDERS grammar of a generated D.96A pack in
 * the importer's default output (packages/grammar-packs/edifact/D96A, git-ignored) or under
 * SPUR_EDIFACT_PACKS, else the invented EDIFACT_ORDERS. Q-1095: the pack is not shipped, so
 * benchmark numbers on the real structure need a pack generated from a UNECE download.
 */
export function edifactGrammarSource(
  env: NodeJS.ProcessEnv = process.env,
): { kind: 'generated'; file: string } | { kind: 'invented' } {
  const own = join(
    dirname(require.resolve('@spur/grammar-packs/samples/manifest.json')),
    '..',
    'edifact',
  );
  const configured = env[EDIFACT_PACKS_ENV];
  const roots = configured === undefined || configured === '' ? [own] : [own, configured];
  const file = roots.map((r) => join(r, 'D96A', 'ORDERS_D96A.json')).find((f) => existsSync(f));
  return file === undefined ? { kind: 'invented' } : { kind: 'generated', file };
}

function edifactDocument(): GrammarDocument {
  const source = edifactGrammarSource();
  return source.kind === 'generated'
    ? (JSON.parse(readFileSync(source.file, 'utf8')) as GrammarDocument)
    : EDIFACT_ORDERS;
}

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
  edifact: edifactDocument,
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
