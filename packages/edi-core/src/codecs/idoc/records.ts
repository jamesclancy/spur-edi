// The IDoc record type version 40 flat file layout (section 9 "SAP IDoc (flat file)").
//
// SPEC-Q-826: these positions are PROVISIONAL. They are derived from the field order and lengths
// of `EDI_DC40` and `EDI_DD40` and have not been checked against a real IDoc flat file. Every
// position the codec uses is in this file, so a correction changes this table only.

/** One field of a record: 1-based start column and length, as in the section 9 table. */
export interface IdocField {
  readonly start: number;
  readonly length: number;
  /** NUMC: digits, right-aligned, zero-filled (Q-845). Otherwise left-aligned, blank-filled. */
  readonly numeric?: true;
}

/** `TABNAM` of a control record, and the envelope's `documentStart` (CR-043). */
export const CONTROL_RECORD = 'EDI_DC40';
/** Q-845: the `TABNAM` the writer puts in every data record. */
export const DATA_RECORD = 'EDI_DD40';

/** `TABNAM`, first in both records. */
export const TABNAM: IdocField = { start: 1, length: 10 };

/** `DOCNUM` of a control record: the IDoc number. */
export const CONTROL_DOCNUM: IdocField = { start: 14, length: 16, numeric: true };

/** `IDOCTYP` of a control record: the basic type. */
export const CONTROL_IDOCTYP: IdocField = { start: 424, length: 8 };

// Q-845: only these control fields are read; every other control column is written blank.
/** The control record fields the tree carries. */
export const CONTROL_FIELDS: Readonly<Record<string, IdocField>> = {
  DOCNUM: CONTROL_DOCNUM,
  RCVPOR: { start: 45, length: 10 },
  RCVPRT: { start: 55, length: 2 },
  RCVPRN: { start: 57, length: 10 },
  SNDPOR: { start: 179, length: 10 },
  SNDPRT: { start: 189, length: 2 },
  SNDPRN: { start: 191, length: 10 },
  MESTYP: { start: 418, length: 6 },
  IDOCTYP: CONTROL_IDOCTYP,
  CIMTYP: { start: 432, length: 8 },
};

/** Characters in a control record (`EXPRSS` at 464 is the last). */
export const CONTROL_WIDTH = 464;

/** The data record header; the codec fills these, the tree never holds them. */
export const DATA_HEADER = {
  DOCNUM: { start: 14, length: 16, numeric: true },
  SEGNUM: { start: 30, length: 6, numeric: true },
  SEGNAM: { start: 36, length: 10 },
  PSGNUM: { start: 46, length: 6, numeric: true },
  HLEVEL: { start: 52, length: 2, numeric: true },
} as const satisfies Record<string, IdocField>;

/** First column of the segment data area `SDATA`, and its length. */
export const SDATA_START = 56;
export const SDATA_LENGTH = 1000;
/** Characters in a full data record. */
export const DATA_WIDTH = SDATA_START - 1 + SDATA_LENGTH;

/** The text of `field` in a record given as an array of characters, padding left in. */
export const cut = (chars: readonly string[], { start, length }: IdocField): string =>
  chars.slice(start - 1, start - 1 + length).join('');

/** A value as read: blanks removed, and leading zeros of a NUMC field (`000` reads as `0`). */
export function readValue(text: string, field: IdocField): string {
  const trimmed = field.numeric ? text.trim() : text.trimEnd();
  return field.numeric && /^\d+$/.test(trimmed) ? trimmed.replace(/^0+(?=\d)/, '') : trimmed;
}

/** The message type of an IDoc: `IDOCTYP`, or `<IDOCTYP>_<CIMTYP>` with an extension (Q-826). */
export const idocMessageType = (basicType: string, extension: string | undefined): string =>
  extension === undefined || extension === '' ? basicType : `${basicType}_${extension}`;
