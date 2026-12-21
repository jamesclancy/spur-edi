// Fixed-width tokenizer (WP-105): each line is one record, identified by the value at
// `syntax.recordId`; fields are cut by `start` and `length` and lose their padding.
import type { Issue } from '../../issues/index.ts';
import type { RecordToken } from '../../structure/tree-builder.ts';
import type { FieldValue } from '../../tree/types.ts';
import { setField } from '../json/grammar-mode.ts';
import type { FixedLayout, RecordLayout } from './layout.ts';
import { type Line, readLines } from './lines.ts';
import { stripValue } from './pad.ts';

/**
 * Field holding the whole line of a record whose id the grammar does not define, so the record
 * survives a round trip (REQ-GRM-006). The structure engine reports the record itself.
 */
export const FIXED_LINE_FIELD = '$line';

/** Record tokens of `input`, read lazily; `issues` fills as the records are iterated. */
export function tokenizeFixed(
  input: Uint8Array,
  layout: FixedLayout,
): { records: Iterable<RecordToken>; issues: Issue[] } {
  const issues: Issue[] = [];
  function* records(): Generator<RecordToken> {
    for (const line of readLines(input, layout.charset)) {
      const token = tokenOf(line, layout, issues);
      if (token !== undefined) yield token;
    }
  }
  return { records: records(), issues };
}

function tokenOf(line: Line, layout: FixedLayout, issues: Issue[]): RecordToken | undefined {
  const at = { segment: line.number, offset: line.offset };
  if (line.text === undefined) {
    issues.push({
      code: 'PARSE_SYNTAX',
      severity: 'error',
      message: `Line ${line.number} is not valid in the grammar charset: ${line.error?.message}`,
      ...at,
    });
    return undefined;
  }
  if (line.text === '') {
    // SPEC-Q-162: an empty line holds no record id; it is reported under `unknownRecord`.
    issues.push({
      code: 'PARSE_STRUCTURE',
      severity: layout.unknownSeverity,
      message: `Line ${line.number} is empty`,
      ...at,
    });
    return undefined;
  }
  const chars = Array.from(line.text);
  const id = chars.slice(layout.idStart, layout.idStart + layout.idLength).join('');
  const record = layout.byRecordId.get(id);
  if (record === undefined) {
    // The structure engine reports `record.unknown` with the node path, line and offset.
    return { id, fields: { [FIXED_LINE_FIELD]: line.text }, ...at };
  }
  if (chars.length !== record.width) {
    // SPEC-Q-162: a line shorter or longer than its layout is PARSE_SYNTAX under `length`.
    const relation = chars.length < record.width ? 'shorter' : 'longer';
    issues.push({
      code: 'PARSE_SYNTAX',
      severity: layout.lengthSeverity,
      message: `Line ${line.number} of record ${record.rec} has ${chars.length} characters, ${relation} than its layout of ${record.width}`,
      recordId: record.rec,
      ...at,
    });
  }
  return { id: record.rec, fields: fieldsOf(record, chars, layout), ...at };
}

function fieldsOf(
  record: RecordLayout,
  chars: readonly string[],
  layout: FixedLayout,
): Record<string, FieldValue> {
  const cut = (start: number, length: number): string =>
    chars.slice(start, start + length).join('');
  const fields: Record<string, FieldValue> = {};
  for (const field of record.fields) {
    if (field.slot !== undefined) {
      const value = stripValue(
        field.slot,
        cut(field.slot.start, field.slot.length),
        layout.decimalMark,
      );
      if (value !== undefined) setField(fields, field.id, value);
      continue;
    }
    const subs: Record<string, string> = {};
    let any = false;
    for (const [sub, slot] of field.subs) {
      const value = stripValue(slot, cut(slot.start, slot.length), layout.decimalMark);
      if (value === undefined) continue;
      setField(subs, sub, value);
      any = true;
    }
    if (any) setField(fields, field.id, subs);
  }
  return fields;
}
