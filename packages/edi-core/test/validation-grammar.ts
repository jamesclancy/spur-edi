// An inline grammar with one field per section 9 field property, for the WP-110 validator tests.
import {
  type EffectiveGrammar,
  GrammarCache,
  type GrammarDocument,
  grammarSource,
  loadGrammar,
  type Strictness,
  validateGrammar,
} from '@spur/grammar';
import type { FieldValue, Node } from '../src/index.ts';

export const STRICT: Strictness = {
  unknownRecord: 'error',
  length: 'error',
  mandatory: 'error',
  codes: 'error',
};

export const LENIENT: Strictness = {
  unknownRecord: 'warn',
  length: 'warn',
  mandatory: 'warn',
  codes: 'warn',
};

export function validationDoc(
  strictness: Strictness | undefined = STRICT,
  decimalMark: '.' | ',' = '.',
): GrammarDocument {
  return validateGrammar({
    grammar: 1,
    editype: 'edifact',
    messageType: 'VTEST',
    version: 1,
    extends: null,
    syntax: { decimalMark, ...(strictness === undefined ? {} : { strictness }) },
    structure: [
      { record: 'HDR', min: 1, max: 1 },
      {
        group: 'G1',
        max: 9,
        children: [
          { record: 'LIN', min: 1, max: 1 },
          { record: 'QTY', max: 5 },
        ],
      },
    ],
    records: {
      HDR: {
        fields: [
          { id: 'K1', type: 'AN', req: true, min: 2, max: 5 },
          { id: 'A1', type: 'A', max: 10 },
          { id: 'N1', type: 'N', max: 4, decimals: 2 },
          { id: 'R1', type: 'R', max: 6, decimals: 2 },
          { id: 'R2', type: 'R', max: 6 },
          { id: 'D1', type: 'DT', format: 'CCYYMMDD' },
          { id: 'D2', type: 'DT' },
          { id: 'D3', type: 'DT', format: 'YY-MM-DD' },
          { id: 'T1', type: 'TM', format: 'HHmm' },
          { id: 'T2', type: 'TM' },
          { id: 'T3', type: 'TM', format: 'HH:mm:SS' },
          { id: 'C1', type: 'ID', max: 3, codes: 'list_a' },
          { id: 'X1', type: 'ID', codes: 'list_missing' },
          { id: 'B1', type: 'B' },
          { id: 'RP', type: 'AN', max: 3, repeat: 2 },
          {
            id: 'C9',
            req: true,
            repeat: 2,
            composite: [
              { id: 'S1', type: 'AN', req: true, max: 3, codes: 'list_a' },
              { id: 'S2', type: 'R', decimals: 1 },
            ],
          },
          { id: 'C8', composite: [{ id: 'S1', type: 'AN', req: true }] },
        ],
      },
      LIN: { fields: [{ id: 'L1', type: 'N', req: true, max: 6 }] },
      QTY: { fields: [{ id: 'Q1', type: 'R', req: true, max: 15 }] },
    },
  });
}

/** Compiles the validation grammar under `strictness` (a fresh cache, so variants never mix). */
export function validationGrammar(
  strictness: Strictness | undefined = STRICT,
  decimalMark: '.' | ',' = '.',
): EffectiveGrammar {
  return loadGrammar(
    'edifact/VTEST@1',
    grammarSource([validationDoc(strictness, decimalMark)]),
    new GrammarCache(),
  ).compiled;
}

/** A header that satisfies the grammar. */
export const VALID_HDR: Record<string, FieldValue> = { K1: 'AB', C9: { S1: 'X' } };

/** A tree with one header (fields merged over VALID_HDR) and one line group. */
export function vtree(hdr: Record<string, FieldValue> = {}, extra: Node[] = []): Node {
  return {
    rec: 'VTEST',
    f: {},
    c: [
      { rec: 'HDR', f: { ...VALID_HDR, ...hdr } },
      {
        rec: 'G1',
        f: {},
        c: [
          { rec: 'LIN', f: { L1: '1' } },
          { rec: 'QTY', f: { Q1: '5' } },
        ],
      },
      ...extra,
    ],
  };
}
