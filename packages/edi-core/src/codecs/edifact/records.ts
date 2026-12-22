// Maps raw segments to record tokens with the section 9 field addresses: element n is the
// grammar record's field n; composites hold their components by sub-field id (`C002.1001`);
// a repeated simple element is a list; repetition r >= 2 of a composite sits under `C516[r]`
// (SPEC-Q-079). Empty elements and components are left out.
//
// SPEC-Q-171: elements and components the grammar does not define are kept under positional
// keys `_<n>` (element n, or component n of a composite), so a round trip loses nothing.
import type { ErrorSeverity } from '@spur/domain';
import type { Field, GrammarDocument, RecordDef } from '@spur/grammar';
import { parseR } from '../../decimal/index.ts';
import type { RecordToken } from '../../structure/tree-builder.ts';
import type { FieldValue } from '../../tree/types.ts';
import type { IssueLog } from '../issue-log.ts';
import { setField } from '../json/grammar-mode.ts';
import type { RawElement, RawSegment } from './scanner.ts';
import type { EdifactDecimalMark } from './syntax.ts';

/** The key of a positional (undefined) element or component. */
export const positional = (n: number): string => `_${n}`;

/** The key of repetition `r` (1-based) of a composite stored under `key` (SPEC-Q-079). */
export const repetitionKey = (key: string, r: number): string => (r === 1 ? key : `${key}[${r}]`);

// SPEC-Q-174
/**
 * Rewrites an `R` value from one decimal mark to the other. Values that are not valid `R` text
 * with mark `from` stay as they are, for the field validator to report (WP-110).
 */
export function convertMark(
  value: string,
  from: EdifactDecimalMark,
  to: EdifactDecimalMark,
): string {
  if (from === to || !value.includes(from)) return value;
  try {
    parseR(value, { decimalMark: from });
  } catch {
    return value;
  }
  return value.replace(from, to);
}

const isEmpty = (element: RawElement): boolean =>
  element.every((rep) => rep.every((c) => c === ''));

export class RecordMapper {
  readonly #records: Readonly<Record<string, RecordDef>>;
  readonly #issues: IssueLog | undefined;
  readonly #unknown: ErrorSeverity;
  readonly #to: EdifactDecimalMark;

  /**
   * `R` values are rewritten from the segment's decimal mark to `to`, the grammar's, so a tree
   * does not depend on the UNA (REQ-GRM-007).
   */
  constructor(
    grammar: Pick<GrammarDocument, 'records' | 'syntax'>,
    issues: IssueLog | undefined,
    to: EdifactDecimalMark,
  ) {
    this.#records = grammar.records ?? {};
    this.#issues = issues;
    this.#unknown = grammar.syntax?.strictness?.unknownRecord === 'warn' ? 'warning' : 'error';
    this.#to = to;
  }

  map(segment: RawSegment): RecordToken {
    const from = segment.separators.decimal;
    const def = Object.hasOwn(this.#records, segment.tag) ? this.#records[segment.tag] : undefined;
    const defs = def?.fields;
    const fields: Record<string, FieldValue> = {};
    segment.elements.forEach((element, index) => {
      if (isEmpty(element)) return;
      const field = defs?.[index];
      const key = field?.id ?? positional(index + 1);
      if (defs !== undefined && field === undefined) {
        this.#issue(
          this.#unknown,
          'PARSE_STRUCTURE',
          `is not defined in the grammar`,
          segment,
          key,
        );
      }
      if (field?.composite !== undefined) {
        this.#composite(fields, key, element, field, segment, from);
      } else if (element.some((rep) => rep.length > 1)) {
        if (field !== undefined) {
          this.#issue(
            'error',
            'PARSE_SYNTAX',
            'is a simple field but has components',
            segment,
            key,
          );
        }
        this.#composite(fields, key, element, undefined, segment, from);
      } else {
        const values = element.map((rep) => this.#convert(rep[0] as string, field, from));
        while (values.length > 1 && values.at(-1) === '') values.pop();
        setField(fields, key, values.length === 1 ? (values[0] as string) : values);
      }
    });
    return { id: segment.tag, fields, segment: segment.number, offset: segment.offset };
  }

  #composite(
    fields: Record<string, FieldValue>,
    key: string,
    element: RawElement,
    field: Field | undefined,
    segment: RawSegment,
    from: EdifactDecimalMark,
  ): void {
    element.forEach((rep, r) => {
      const out: Record<string, string> = {};
      rep.forEach((component, j) => {
        if (component === '') return;
        const sub = field?.composite?.[j];
        const subKey = sub?.id ?? positional(j + 1);
        if (field !== undefined && sub === undefined) {
          const address = `${key}.${subKey}`;
          this.#issue(
            this.#unknown,
            'PARSE_STRUCTURE',
            'is not defined in the grammar',
            segment,
            address,
          );
        }
        setField(out, subKey, this.#convert(component, sub, from));
      });
      if (Object.keys(out).length > 0) setField(fields, repetitionKey(key, r + 1), out);
    });
  }

  #convert(value: string, field: { type?: string } | undefined, from: EdifactDecimalMark): string {
    return field?.type === 'R' ? convertMark(value, from, this.#to) : value;
  }

  #issue(
    severity: ErrorSeverity,
    code: 'PARSE_STRUCTURE' | 'PARSE_SYNTAX',
    problem: string,
    segment: RawSegment,
    field: string,
  ): void {
    this.#issues?.push({
      code,
      severity,
      message: `Field ${field} of record ${segment.tag} ${problem}`,
      recordId: segment.tag,
      field,
      segment: segment.number,
      offset: segment.offset,
    });
  }
}
