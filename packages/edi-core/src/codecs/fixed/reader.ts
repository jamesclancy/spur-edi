// Fixed-width tokenizer (WP-105): each line is one record, identified by the value at
// `syntax.recordId`; fields are cut by `start` and `length` and lose their padding.
import type { Issue } from '../../issues/index.ts';
import type { RecordToken } from '../../structure/tree-builder.ts';
import { MAX_TREE_NODES } from '../../tree/schema.ts';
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

/** Bounds on what one tokenize call collects, so untrusted input cannot grow it without end. */
export interface FixedLimits {
  /** Most nodes the tree built from the tokens may hold, root included. */
  readonly maxNodes: number;
  /** Most issues the tokenizer itself reports, besides the one that stops it. */
  readonly maxIssues: number;
}

// SPEC-Q-122 (decided): the codec rejects input whose tree would hold more than `MAX_TREE_NODES`
// nodes, with line and byte offset, so it never feeds the tree builder a tree `parseTree` would
// reject. SPEC-Q-183: the tokenizer's own issues are bound by the same number.
export const FIXED_LIMITS: FixedLimits = { maxNodes: MAX_TREE_NODES, maxIssues: MAX_TREE_NODES };

/**
 * Record tokens of `input`, read lazily; `issues` fills as the records are iterated. Reading stops
 * with a `PARSE_STRUCTURE` error at the line that would pass `limits`; the records before it stay.
 */
export function tokenizeFixed(
  input: Uint8Array,
  layout: FixedLayout,
  limits: FixedLimits = FIXED_LIMITS,
): { records: Iterable<RecordToken>; issues: Issue[] } {
  const issues: Issue[] = [];
  const stop = (line: Line, what: string): void => {
    issues.push({
      code: 'PARSE_STRUCTURE',
      severity: 'error',
      message: `Line ${line.number}, byte ${line.offset} ${what}; the rest of the input is not read`,
      segment: line.number,
      offset: line.offset,
    });
  };
  function* records(): Generator<RecordToken> {
    // SPEC-Q-183: each token counts the most nodes it can add, so the tree stays within the cap
    // whatever the tree builder makes of it.
    let nodes = 1;
    for (const line of readLines(input, layout.charset)) {
      const found: Issue[] = [];
      const token = tokenOf(line, layout, found);
      if (issues.length + found.length > limits.maxIssues) {
        stop(line, `makes the input report more than ${limits.maxIssues} issues`);
        return;
      }
      if (token !== undefined) {
        nodes += layout.nodeBound.get(token.id) ?? 1;
        if (nodes > limits.maxNodes) {
          stop(line, `makes the tree hold more than ${limits.maxNodes} nodes`);
          return;
        }
      }
      issues.push(...found);
      if (token !== undefined) yield token;
    }
  }
  return { records: records(), issues };
}

/**
 * The first `limit` code points of `text`, and how many code points `text` holds in all. Only the
 * head is split into strings, so a huge line costs no more than its own text (REQ-GRM-005). A lone
 * surrogate counts as one code point, as `Array.from` counts it.
 */
export function headOf(text: string, limit: number): { chars: string[]; length: number } {
  const chars: string[] = [];
  let length = 0;
  for (let i = 0; i < text.length; length++) {
    const unit = text.charCodeAt(i);
    const next = text.charCodeAt(i + 1);
    const width = unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 2 : 1;
    if (chars.length < limit) chars.push(text.slice(i, i + width));
    i += width;
  }
  return { chars, length };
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
  const { chars, length } = headOf(line.text, layout.maxWidth);
  const id = chars.slice(layout.idStart, layout.idStart + layout.idLength).join('');
  const record = layout.byRecordId.get(id);
  if (record === undefined) {
    // The structure engine reports `record.unknown` with the node path, line and offset.
    return { id, fields: { [FIXED_LINE_FIELD]: line.text }, ...at };
  }
  if (length !== record.width) {
    // SPEC-Q-162: a line shorter or longer than its layout is PARSE_SYNTAX under `length`.
    const relation = length < record.width ? 'shorter' : 'longer';
    issues.push({
      code: 'PARSE_SYNTAX',
      severity: layout.lengthSeverity,
      message: `Line ${line.number} of record ${record.rec} has ${length} characters, ${relation} than its layout of ${record.width}`,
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
