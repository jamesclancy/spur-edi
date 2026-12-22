// Grammars for the typegen tests: the two sample grammars from packages/grammar-packs, plus
// small test grammars for what the samples do not show.
import { grammarSource, type ResolvedGrammar, resolveGrammar } from '../../src/resolve.ts';
import type { CodeDoc, CodeListSource } from '../../src/typegen/index.ts';
import type { GrammarDocument } from '../../src/types.ts';
import { parseGrammar } from '../../src/validate.ts';
import { sampleFiles } from '../load.ts';

const sample = (suffix: string): GrammarDocument => {
  const entry = Object.entries(sampleFiles).find(([path]) => path.endsWith(suffix));
  if (entry === undefined) throw new Error(`missing sample ${suffix}`);
  return parseGrammar(entry[1], suffix.endsWith('.json') ? 'json' : 'yaml');
};

/** packages/grammar-packs/samples/edifact/ORDERS_D96A.sample.yaml */
export const ordersSample = sample('edifact/ORDERS_D96A.sample.yaml');
/** packages/grammar-packs/samples/json/acme_order_v1.sample.json */
export const acmeJsonSample = sample('json/acme_order_v1.sample.json');

/**
 * SPEC-Q-233: the section 10 example writes `order` and `order/lines`, which the sample
 * `json/acme_order_v1` (`header`, `lines/line`) does not have. This test grammar has the
 * example's output shape under the same message type, so the example compiles verbatim.
 */
export const acmeJsonSection10: GrammarDocument = {
  grammar: 1,
  editype: 'json',
  messageType: 'acme_order_v1',
  version: 1,
  title: 'ACME order (section 10 example shape)',
  syntax: { charset: 'UTF-8' },
  structure: [
    {
      group: 'order',
      min: 1,
      max: 1,
      children: [
        { record: 'order', min: 1, max: 1 },
        { record: 'lines', max: 9999 },
      ],
    },
  ],
  records: {
    order: {
      fields: [
        { id: 'number', type: 'AN', max: 35 },
        { id: 'buyer', type: 'AN', max: 35 },
        { id: 'date', type: 'DT', format: 'CCYY-MM-DD' },
      ],
    },
    lines: {
      fields: [
        { id: 'line', type: 'AN', max: 6 },
        { id: 'gtin', type: 'AN', max: 35 },
        { id: 'qty', type: 'R', max: 15 },
        { id: 'uom', type: 'AN', max: 3 },
      ],
    },
  },
};

/** Relative paths from nested groups, and a repeating composite (C516 repeats). */
export const invoicTest: GrammarDocument = {
  grammar: 1,
  editype: 'edifact',
  messageType: 'INVOIC_TEST',
  version: 1,
  syntax: { separators: { segment: "'", element: '+', component: ':' } },
  structure: [
    { record: 'BGM', min: 1, max: 1 },
    {
      group: 'SG25',
      max: 999,
      children: [
        { record: 'LIN', min: 1, max: 1 },
        { record: 'QTY', max: 5 },
        { record: 'MOA', max: 5 },
        { group: 'SG26', max: 9, children: [{ record: 'ALC', min: 1, max: 1 }] },
      ],
    },
  ],
  records: {
    BGM: { fields: [{ id: '1004', type: 'AN', max: 35 }] },
    LIN: { fields: [{ id: '1082', type: 'AN', max: 6 }] },
    QTY: {
      fields: [
        {
          id: 'C186',
          composite: [
            { id: '6063', type: 'AN', max: 3 },
            { id: '6060', type: 'R', max: 15 },
          ],
        },
      ],
    },
    MOA: {
      title: 'Monetary amount',
      fields: [
        {
          id: 'C516',
          repeat: 3,
          composite: [
            { id: '5025', type: 'AN', max: 3, title: 'Monetary amount type qualifier' },
            { id: '5004', type: 'R', max: 18 },
            { id: '6345', type: 'AN', max: 3 },
          ],
        },
        { id: '4405', type: 'AN', max: 3, repeat: 2 },
      ],
    },
    ALC: { fields: [{ id: '5463', type: 'AN', max: 3 }] },
  },
};

/** REQ-GRM-017: a partner overlay that adds notes to BGM. */
export const ordersAcmeOverlay: GrammarDocument = {
  grammar: 1,
  editype: 'edifact',
  messageType: 'ORDERS_D96A',
  version: 2,
  extends: 'edifact/ORDERS_D96A@1',
  records: {
    BGM: { notes: 'ACME sends one order per interchange.' },
  },
};

const resolve = (docs: GrammarDocument[], top: GrammarDocument): ResolvedGrammar =>
  resolveGrammar(
    { editype: top.editype, messageType: top.messageType, version: top.version },
    grammarSource(docs),
  );

export const orders = resolve([ordersSample], ordersSample);
export const ordersAcme = resolve([ordersSample, ordersAcmeOverlay], ordersAcmeOverlay);
export const acmeJson = resolve([acmeJsonSample], acmeJsonSample);
export const acmeJson10 = resolve([acmeJsonSection10], acmeJsonSection10);
export const invoic = resolve([invoicTest], invoicTest);

/** D.96A code lists the ORDERS sample uses (REQ-GRM-016), from packages/grammar-packs. */
const codeFiles = import.meta.glob('../../../grammar-packs/edifact/D96A/codes/edifact_*.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});

interface CodeListFile {
  code: string;
  entries: Record<string, { meaning?: string }>;
}

const lists = new Map<string, CodeDoc[]>(
  Object.values(codeFiles).map((text) => {
    const file = JSON.parse(text) as CodeListFile;
    const docs = Object.entries(file.entries).map(([code, e]) => ({
      code,
      meaning: e.meaning ?? '',
    }));
    return [file.code, docs];
  }),
);

export const d96aCodes: CodeListSource = (id) => lists.get(id);
