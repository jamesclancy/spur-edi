// Valid grammar documents written as TypeScript. `satisfies GrammarDocument` makes tsc prove
// they type-check; test/valid.test.ts proves they validate against grammar.v1.json (AC9).
import type { GrammarDocument } from '../../../src/types.ts';

export const minimalBase = {
  grammar: 1,
  editype: 'edifact',
  messageType: 'TEST',
  version: 1,
  syntax: { separators: { segment: "'", element: '+' } },
  structure: [{ record: 'AAA', min: 1, max: 1 }],
  records: { AAA: { fields: [{ id: '1', type: 'AN', max: 3 }] } },
} satisfies GrammarDocument;

/** REQ-GRM-017: adds description and notes to an existing record, nothing else. */
export const docsOnlyOverlay = {
  grammar: 1,
  editype: 'edifact',
  messageType: 'ORDERS_D96A',
  version: 1,
  extends: 'edifact/ORDERS_D96A@3',
  records: {
    BGM: {
      description: 'ACME sends one order per interchange.',
      notes: 'ACME uses 1004 as its order number.',
    },
  },
} satisfies GrammarDocument;

/** REQ-GRM-002: object ref without version; structure replaced whole, syntax merged. */
export const objectRefOverlay = {
  grammar: 1,
  editype: 'edifact',
  messageType: 'ORDERS_D96A',
  version: 2,
  extends: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  syntax: { strictness: { codes: 'error' } },
  structure: [
    { record: 'UNH', min: 1, max: 1 },
    { record: 'BGM', min: 1, max: 1 },
    { group: 'SG25', max: 10, children: [{ record: 'LIN', min: 1 }] },
    { record: 'UNT', min: 1, max: 1 },
  ],
} satisfies GrammarDocument;

/** Every node type with every documentation property, plus per-editype fixed extras. */
export const fullyDocumentedFixed = {
  grammar: 1,
  editype: 'fixed',
  messageType: 'demo_fixed',
  version: 4,
  extends: null,
  title: 'Demo',
  description: 'A *demo* grammar.',
  usage: 'optional',
  example: 'HDR0001',
  notes: 'Root notes.',
  seeAlso: ['https://example.com/demo', 'urn:spur:wp:006'],
  deprecated: { reason: 'Use demo_fixed version 5.' },
  syntax: {
    charset: 'ISO-8859-1',
    recordId: { start: 1, length: 3 },
    decimalMark: ',',
    strictness: { unknownRecord: 'warn', length: 'warn', mandatory: 'error', codes: 'warn' },
  },
  structure: [
    {
      group: 'G',
      min: 1,
      max: 5,
      title: 'Group',
      description: 'Group doc.',
      usage: 'required',
      example: 'HDR0001',
      notes: 'Group notes.',
      seeAlso: ['https://example.com/g'],
      deprecated: { reason: 'Old group.' },
      children: [{ record: 'HDR', min: 1, max: 1 }],
    },
  ],
  records: {
    HDR: {
      recordId: 'HDR',
      title: 'Header',
      description: 'Record doc.',
      usage: 'required',
      example: 'HDR0001',
      notes: 'Record notes.',
      seeAlso: ['https://example.com/hdr'],
      deprecated: { reason: 'Old record.' },
      fields: [
        {
          id: 'n',
          name: 'number',
          type: 'N',
          req: true,
          min: 1,
          max: 4,
          decimals: 0,
          repeat: 1,
          start: 4,
          length: 4,
          pad: '0',
          align: 'right',
          title: 'Number',
          description: 'Field doc.',
          usage: 'recommended',
          example: '0001',
          notes: 'Field notes.',
          seeAlso: ['https://example.com/n'],
          deprecated: { reason: 'Old field.' },
        },
        {
          id: 'c',
          title: 'Composite',
          description: 'Composite doc.',
          usage: 'not-used',
          example: '20261221',
          notes: 'Composite notes.',
          seeAlso: ['https://example.com/c'],
          deprecated: { reason: 'Old composite.' },
          composite: [
            { id: 'd', type: 'DT', format: 'CCYYMMDD', start: 8, length: 8, codes: 'demo_codes' },
          ],
        },
      ],
    },
  },
} satisfies GrammarDocument;

export const csvExtras = {
  grammar: 1,
  editype: 'csv',
  messageType: 'demo_csv',
  version: 1,
  syntax: { delimiter: ';', quote: '"', header: true, recordIdColumn: 2 },
  structure: [{ record: 'R', max: 100 }],
  records: { R: { fields: [{ id: 'a', type: 'AN' }] } },
} satisfies GrammarDocument;

export const xmlExtras = {
  grammar: 1,
  editype: 'xml',
  messageType: 'demo_xml',
  version: 1,
  syntax: { root: 'Doc', namespaces: { d: 'urn:example:demo' } },
  structure: [{ record: 'Item', max: 100 }],
  records: {
    Item: {
      fields: [
        { id: '@code', type: 'ID' },
        { id: 'Text', type: 'AN' },
      ],
    },
  },
} satisfies GrammarDocument;

export const validGrammars: Record<string, GrammarDocument> = {
  minimalBase,
  docsOnlyOverlay,
  objectRefOverlay,
  fullyDocumentedFixed,
  csvExtras,
  xmlExtras,
};
