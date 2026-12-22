// Lines of cells to record tokens: the record id comes from `recordIdColumn` or is the grammar's
// single record, and cells map to the record's fields by column order (section 9 CSV extras).
import type { Field, SubField } from '@spur/grammar';
import type { Issue } from '../../issues/index.ts';
import type { RecordToken } from '../../structure/tree-builder.ts';
import type { FieldValue } from '../../tree/types.ts';
import { setField } from '../json/grammar-mode.ts';
import { CSV_EXTRA_PREFIX, type CsvDialect } from './dialect.ts';
import type { CsvLine } from './tokenizer.ts';

interface At {
  readonly line: number;
  readonly offset: number;
  readonly recordId: string;
}

/** Turns tokenized lines into record tokens, reporting what does not fit the grammar. */
export class CsvRecordReader {
  readonly #dialect: CsvDialect;
  readonly #issues: Issue[];

  constructor(dialect: CsvDialect, issues: Issue[]) {
    this.#dialect = dialect;
    this.#issues = issues;
  }

  *records(lines: Iterable<CsvLine>): Generator<RecordToken> {
    let first = true;
    for (const line of lines) {
      if (first && this.#dialect.header) {
        // SPEC-Q-158 point 1: the header row is skipped unchecked.
        first = false;
        continue;
      }
      first = false;
      const token = this.#record(line);
      if (token !== undefined) yield token;
    }
  }

  #record(line: CsvLine): RecordToken | undefined {
    const column = this.#dialect.recordIdColumn;
    const id = column === undefined ? this.#dialect.singleRecord : line.cells[column - 1];
    if (id === undefined || id === '') {
      // SPEC-Q-158 point 5: a line without a record id is reported and skipped.
      this.#issues.push({
        code: 'PARSE_STRUCTURE',
        severity: 'error',
        message: `Line ${line.line} has no record id in column ${column}`,
        segment: line.line,
        offset: line.offset,
      });
      return undefined;
    }
    const def = this.#dialect.records[id];
    const defs = def?.fields ?? [];
    const at: At = { line: line.line, offset: line.offset, recordId: id };
    const fields: Record<string, FieldValue> = {};
    line.cells.forEach((cell, j) => {
      if (cell === '') return;
      const field = defs[j];
      if (field === undefined) {
        // Unknown records are reported by the structure engine; only known ones are checked here.
        if (def !== undefined) {
          this.#unknown(
            `Column ${j + 1} is not defined for record ${id}`,
            at,
            `${CSV_EXTRA_PREFIX}${j + 1}`,
          );
        }
        setField(fields, `${CSV_EXTRA_PREFIX}${j + 1}`, cell);
        return;
      }
      this.#field(fields, field, cell, at);
    });
    return { id, fields, segment: line.line, offset: line.offset };
  }

  /** Sets the value of `field` from its cell; empty values stay absent (Q-126 point 4). */
  #field(fields: Record<string, FieldValue>, field: Field, cell: string, at: At): void {
    const { component, repetition } = this.#dialect;
    const reps =
      (field.repeat ?? 1) > 1 && repetition !== undefined ? cell.split(repetition) : undefined;
    if (field.composite === undefined) {
      if (reps === undefined) setField(fields, field.id, cell);
      else if (lastPresent(reps) >= 0)
        setField(fields, field.id, reps.slice(0, lastPresent(reps) + 1));
      return;
    }
    // SPEC-Q-158 point 6: components split on separators.component; repeats become `id[n]`.
    const subs = field.composite;
    if (reps === undefined) {
      const value = this.#composite(subs, cell, component, field.id, at);
      if (value !== undefined) setField(fields, field.id, value);
      return;
    }
    reps.forEach((rep, r) => {
      const value = this.#composite(subs, rep, component, `${field.id}[${r + 1}]`, at);
      if (value !== undefined) setField(fields, `${field.id}[${r + 1}]`, value);
    });
  }

  #composite(
    subs: readonly SubField[],
    text: string,
    component: string | undefined,
    address: string,
    at: At,
  ): Record<string, string> | undefined {
    const parts = component === undefined ? [text] : text.split(component);
    const out: Record<string, string> = {};
    let present = false;
    parts.forEach((part, k) => {
      if (part === '') return;
      present = true;
      const sub = subs[k];
      if (sub === undefined) {
        this.#unknown(
          `Component ${k + 1} of field ${address} is not defined`,
          at,
          `${address}.${CSV_EXTRA_PREFIX}${k + 1}`,
        );
        setField(out, `${CSV_EXTRA_PREFIX}${k + 1}`, part);
      } else {
        setField(out, sub.id, part);
      }
    });
    return present ? out : undefined;
  }

  #unknown(message: string, at: At, field: string): void {
    // SPEC-Q-158 point 4: extra columns and components follow the unknownRecord strictness.
    this.#issues.push({
      code: 'PARSE_STRUCTURE',
      severity: this.#dialect.unknown,
      message: `${message} (line ${at.line})`,
      recordId: at.recordId,
      field,
      segment: at.line,
      offset: at.offset,
    });
  }
}

/** Index of the last non-empty item, -1 when all are empty. */
export function lastPresent(items: readonly string[]): number {
  for (let i = items.length - 1; i >= 0; i--) if (items[i] !== '') return i;
  return -1;
}
