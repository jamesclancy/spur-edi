// The IDoc envelope scan (WP-704 AC2, Q-742 point 2): each control record starts a document, which
// ends before the next control record or at the end of the file. One interchange per IDoc, whose
// header is the control record, so each IDoc keeps its own partners.
import type { DocumentBoundary, InterchangeInfo } from '../../codec.ts';
import type { FieldValue } from '../../tree/types.ts';
import {
  CONTROL_FIELDS,
  CONTROL_IDOCTYP,
  CONTROL_RECORD,
  CONTROL_WIDTH,
  cut,
  idocMessageType,
  readValue,
  TABNAM,
} from './records.ts';

const LF = 0x0a;
const CR = 0x0d;
const UTF8_BOM = [0xef, 0xbb, 0xbf];

/** The characters of `bytes[start, end)`, one per byte. */
function latin1(bytes: Uint8Array, start: number, end: number): string[] {
  const chars: string[] = [];
  for (let i = start; i < end; i++) chars.push(String.fromCharCode(bytes[i] as number));
  return chars;
}

/**
 * Finds the IDocs of a flat file without reading their data records. Control record columns are
 * read one byte per character: the fields the scan needs hold ASCII only. Data records before the
 * first control record belong to no document.
 */
export function scanIdoc(input: Uint8Array): InterchangeInfo[] {
  const bytes = input;
  const found: { start: number; segment: number; fields: Record<string, FieldValue> }[] = [];
  let start = UTF8_BOM.every((b, i) => bytes[i] === b) ? UTF8_BOM.length : 0;
  for (let segment = 1; start < bytes.length; segment++) {
    const lf = bytes.indexOf(LF, start);
    const end = lf === -1 ? bytes.length : lf + 1;
    let stop = Math.min(lf === -1 ? end : lf, start + CONTROL_WIDTH);
    if (stop === lf && bytes[stop - 1] === CR) stop--;
    // The whole TABNAM, as the reader compares it. A control record must also reach IDOCTYP: an
    // IDoc without a basic type names no grammar, and the bound keeps each boundary the scan
    // holds behind at least that many bytes of input (Q-845).
    const tabnam = latin1(bytes, start, Math.min(stop, start + TABNAM.length));
    if (
      stop - start >= CONTROL_IDOCTYP.start &&
      readValue(tabnam.join(''), TABNAM) === CONTROL_RECORD
    ) {
      found.push({ start, segment, fields: controlFields(latin1(bytes, start, stop)) });
    }
    start = end;
  }
  return found.map(({ start, segment, fields }, i) => {
    const range = { start, end: found[i + 1]?.start ?? bytes.length };
    const text = (id: string): string | undefined => {
      const value = fields[id];
      return typeof value === 'string' ? value : undefined;
    };
    const document: DocumentBoundary = {
      range,
      messageType: idocMessageType(text('IDOCTYP') ?? '', text('CIMTYP')),
      ...(text('DOCNUM') === undefined ? {} : { reference: text('DOCNUM') }),
    };
    return {
      range,
      header: { id: CONTROL_RECORD, fields, segment, offset: start },
      groups: [],
      documents: [document],
    };
  });
}

function controlFields(chars: readonly string[]): Record<string, FieldValue> {
  const fields: Record<string, FieldValue> = {};
  for (const [id, field] of Object.entries(CONTROL_FIELDS)) {
    const value = readValue(cut(chars, field), field);
    if (value !== '') fields[id] = value;
  }
  return fields;
}
