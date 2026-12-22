// Spur's own definitions of the X12 envelope records (ISA, GS, ST, SE, GE, IEA). Original work:
// the X12 syntax (ISA layout, envelope nesting, counts) is not the licensed part (REQ-GRM-012,
// ADR-012). They match the envelope records of the x12 sample grammar
// (packages/grammar-packs/samples/x12/ZZ_DEMO_ORDER.sample.yaml); a test keeps the two equal.
import type { RecordDef, Syntax } from '../../types.ts';

/** Envelope segment ids. A customer's body segment may not reuse one. */
export const X12_ENVELOPE_SEGMENTS = ['ISA', 'GS', 'ST', 'SE', 'GE', 'IEA'] as const;
export type X12EnvelopeSegment = (typeof X12_ENVELOPE_SEGMENTS)[number];

/** Group names the importer gives the envelope groups, as in the sample grammar. */
export const X12_FUNCTIONAL_GROUP = 'FUNCTIONAL_GROUP';
export const X12_TRANSACTION_SET_GROUP = 'TRANSACTION_SET';

/** The syntax block of an imported grammar, as in the sample grammar. */
export function x12Syntax(): Syntax {
  return {
    separators: { segment: '~', element: '*', component: ':', repetition: '^' },
    decimalMark: '.',
    strictness: { unknownRecord: 'error', length: 'error', mandatory: 'error', codes: 'warn' },
  };
}

const n0 = (id: string, title: string, min: number, max: number) =>
  ({ id, title, type: 'N', min, max, decimals: 0, req: true }) as const;
const text = (id: string, title: string, type: 'ID' | 'AN', min: number, max: number) =>
  ({ id, title, type, min, max, req: true }) as const;

/** The envelope record definitions, freshly built so callers may change their copy. */
export function x12EnvelopeRecords(): Record<X12EnvelopeSegment, RecordDef> {
  return {
    ISA: {
      title: 'Interchange header',
      description: 'Fixed-width interchange header. Its element widths define the separators.',
      fields: [
        text('ISA01', 'Authorization qualifier', 'ID', 2, 2),
        // Q-216: blank in practice; the codec reads a blank fixed-width value as absent.
        { id: 'ISA02', title: 'Authorization value', type: 'AN', max: 10 },
        text('ISA03', 'Security qualifier', 'ID', 2, 2),
        { id: 'ISA04', title: 'Security value', type: 'AN', max: 10 },
        text('ISA05', 'Sender id qualifier', 'ID', 2, 2),
        // Q-216: the codec trims the padding, so ISA06 and ISA08 have no minimum length.
        { id: 'ISA06', title: 'Sender id', type: 'AN', max: 15, req: true },
        text('ISA07', 'Receiver id qualifier', 'ID', 2, 2),
        { id: 'ISA08', title: 'Receiver id', type: 'AN', max: 15, req: true },
        {
          id: 'ISA09',
          title: 'Interchange date',
          type: 'DT',
          min: 6,
          max: 6,
          format: 'YYMMDD',
          req: true,
        },
        {
          id: 'ISA10',
          title: 'Interchange time',
          type: 'TM',
          min: 4,
          max: 4,
          format: 'HHmm',
          req: true,
        },
        text('ISA11', 'Repetition separator', 'AN', 1, 1),
        text('ISA12', 'Interchange version', 'ID', 5, 5),
        n0('ISA13', 'Interchange control number', 9, 9),
        text('ISA14', 'Acknowledgement requested', 'ID', 1, 1),
        text('ISA15', 'Test or production flag', 'ID', 1, 1),
        text('ISA16', 'Component separator', 'AN', 1, 1),
      ],
    },
    GS: {
      title: 'Functional group header',
      fields: [
        text('GS01', 'Functional group code', 'ID', 2, 2),
        text('GS02', 'Application sender code', 'AN', 2, 15),
        text('GS03', 'Application receiver code', 'AN', 2, 15),
        {
          id: 'GS04',
          title: 'Group date',
          type: 'DT',
          min: 8,
          max: 8,
          format: 'CCYYMMDD',
          req: true,
        },
        // Q-223: HHMM, HHMMSS or HHMMSSDD (hundredths), as min 4 and max 8 allow.
        {
          id: 'GS05',
          title: 'Group time',
          type: 'TM',
          min: 4,
          max: 8,
          format: 'HHmm[SS[dd]]',
          req: true,
        },
        n0('GS06', 'Group control number', 1, 9),
        text('GS07', 'Responsible agency', 'ID', 1, 2),
        text('GS08', 'Version', 'AN', 1, 12),
      ],
    },
    ST: {
      title: 'Transaction set header',
      fields: [
        // SPEC-Q-214: the sample's ST01 documentation names its invented demo set id ZZ1.
        {
          ...text('ST01', 'Transaction set id', 'ID', 3, 3),
          example: 'ZZ1',
          notes: 'ZZ1 is the invented id of the demo set.',
        },
        { ...text('ST02', 'Transaction set control number', 'AN', 4, 9), example: '0001' },
      ],
    },
    SE: {
      title: 'Transaction set trailer',
      fields: [
        n0('SE01', 'Included segment count', 1, 10),
        text('SE02', 'Transaction set control number', 'AN', 4, 9),
      ],
    },
    GE: {
      title: 'Functional group trailer',
      fields: [
        n0('GE01', 'Included transaction set count', 1, 6),
        n0('GE02', 'Group control number', 1, 9),
      ],
    },
    IEA: {
      title: 'Interchange trailer',
      fields: [
        n0('IEA01', 'Included group count', 1, 5),
        n0('IEA02', 'Interchange control number', 9, 9),
      ],
    },
  };
}
