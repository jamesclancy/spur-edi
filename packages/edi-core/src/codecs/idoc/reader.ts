// IDoc tokenizer (WP-704, section 9): one record per line. A control record (`EDI_DC40`) becomes
// an `EDI_DC40` token with the fields of `CONTROL_FIELDS`; a data record becomes a token of the
// segment its `SEGNAM` names, with the fields of its `SDATA` cut as in a fixed-width record.
import type { Issue } from '../../issues/index.ts';
import type { RecordToken } from '../../structure/tree-builder.ts';
import type { FieldValue } from '../../tree/types.ts';
import type { FixedLayout } from '../fixed/layout.ts';
import { readLines } from '../fixed/lines.ts';
import { FIXED_LIMITS, FIXED_LINE_FIELD, fieldsOf, headOf } from '../fixed/reader.ts';
import { IssueLog } from '../issue-log.ts';
import { NodeBound } from '../node-bound.ts';
import {
  CONTROL_DOCNUM,
  CONTROL_FIELDS,
  CONTROL_RECORD,
  CONTROL_WIDTH,
  cut,
  DATA_HEADER,
  DATA_WIDTH,
  readValue,
  SDATA_START,
  TABNAM,
} from './records.ts';

/**
 * Record tokens of `input`, read lazily; `issues` fills as the records are iterated (REQ-GRM-005).
 * `SEGNUM`, `PSGNUM` and `HLEVEL` are not read: the structure engine places segments by the
 * grammar, and the writer computes them again from the tree.
 */
export function tokenizeIdoc(
  input: Uint8Array,
  layout: FixedLayout,
  maxNodes: number = FIXED_LIMITS.maxNodes,
): { records: Iterable<RecordToken>; issues: Issue[] } {
  const log = new IssueLog();
  function* records(): Generator<RecordToken> {
    const nodes = new NodeBound(layout.nodeBound, maxNodes);
    /** `DOCNUM` of the IDoc being read; undefined before the first control record. */
    let docnum: string | undefined;
    for (const line of readLines(input, layout.charset)) {
      const at = { segment: line.number, offset: line.offset };
      if (line.text === undefined) {
        const why = line.error?.message ?? '';
        const message = `Line ${line.number} is not valid in the grammar charset: ${why}`;
        log.push({ code: 'PARSE_SYNTAX', severity: 'error', message, ...at });
        continue;
      }
      const { chars, length } = headOf(line.text, DATA_WIDTH);
      const tabnam = readValue(cut(chars, TABNAM), TABNAM);
      let token: RecordToken | undefined;
      if (tabnam === CONTROL_RECORD) {
        if (length > CONTROL_WIDTH) tooLong(log, layout, CONTROL_RECORD, CONTROL_WIDTH, at);
        const fields: Record<string, FieldValue> = {};
        for (const [id, field] of Object.entries(CONTROL_FIELDS)) {
          const value = readValue(cut(chars, field), field);
          if (value !== '') fields[id] = value;
        }
        docnum = readValue(cut(chars, CONTROL_DOCNUM), CONTROL_DOCNUM);
        token = { id: CONTROL_RECORD, fields, ...at };
      } else {
        token = dataToken(chars, length, layout, log, at);
        if (token !== undefined) checkDocnum(chars, docnum, token, log);
      }
      if (token === undefined) continue;
      if (!nodes.take(token.id)) {
        log.keep({
          code: 'PARSE_STRUCTURE',
          severity: 'error',
          message: `Line ${line.number}, byte ${line.offset} makes the tree hold more than ${nodes.max} nodes; the rest of the input is not read`,
          ...at,
        });
        return;
      }
      yield token;
    }
  }
  return { records: records(), issues: log.issues };
}

interface At {
  readonly segment: number;
  readonly offset: number;
}

function dataToken(
  chars: readonly string[],
  length: number,
  layout: FixedLayout,
  log: IssueLog,
  at: At,
): RecordToken | undefined {
  const segnam = readValue(cut(chars, DATA_HEADER.SEGNAM), DATA_HEADER.SEGNAM);
  if (segnam === '') {
    // SPEC-Q-162: a record without a record id is reported under `unknownRecord`.
    const message = `Line ${at.segment} names no segment`;
    log.push({ code: 'PARSE_STRUCTURE', severity: layout.unknownSeverity, message, ...at });
    return undefined;
  }
  const sdata = chars.slice(SDATA_START - 1);
  const record = layout.byRecordId.get(segnam);
  if (record === undefined) {
    // The structure engine reports `record.unknown` under `unknownRecord` (REQ-GRM-004); the
    // segment data is kept whole, so the record survives a round trip (REQ-GRM-006).
    return { id: segnam, fields: { [FIXED_LINE_FIELD]: sdata.join('').trimEnd() }, ...at };
  }
  if (length > DATA_WIDTH) tooLong(log, layout, record.rec, DATA_WIDTH, at);
  else if (sdata.slice(record.width).some((c) => c !== ' ')) {
    // Data past the segment's last field would be lost on write.
    log.push({
      code: 'PARSE_SYNTAX',
      severity: layout.lengthSeverity,
      message: `Line ${at.segment} of segment ${record.rec} has data past its layout of ${record.width} characters`,
      recordId: record.rec,
      ...at,
    });
  }
  return { id: record.rec, fields: fieldsOf(record, sdata, layout), ...at };
}

/** A data record carries the `DOCNUM` of the control record before it (section 9 "Records"). */
function checkDocnum(
  chars: readonly string[],
  docnum: string | undefined,
  token: RecordToken,
  log: IssueLog,
): void {
  const own = readValue(cut(chars, DATA_HEADER.DOCNUM), DATA_HEADER.DOCNUM);
  if (docnum !== undefined && own === docnum) return;
  const message =
    docnum === undefined
      ? `Line ${token.segment} is a data record before any control record`
      : `Line ${token.segment} carries another IDoc number than its control record`;
  const { segment, offset } = token;
  log.push({ code: 'ENVELOPE_INVALID', severity: 'error', message, segment, offset });
}

function tooLong(log: IssueLog, layout: FixedLayout, rec: string, width: number, at: At): void {
  log.push({
    code: 'PARSE_SYNTAX',
    severity: layout.lengthSeverity,
    message: `Line ${at.segment} of record ${rec} is longer than ${width} characters`,
    recordId: rec,
    ...at,
  });
}
