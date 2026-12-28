// Lines of cells to record tokens: the record id comes from `recordIdColumn` or is the grammar's
// single record, and cells map to the record's fields by column order (section 9 CSV extras).
import type { Field, SubField } from '@spur/grammar';
import type { RecordToken } from '../../structure/tree-builder.ts';
import { MAX_TREE_NODES } from '../../tree/schema.ts';
import type { FieldValue } from '../../tree/types.ts';
import type { IssueLog } from '../issue-log.ts';
import { setField } from '../json/grammar-mode.ts';
import { NodeBound } from '../node-bound.ts';
import { CSV_EXTRA_PREFIX, type CsvDialect } from './dialect.ts';
import type { CsvLine } from './tokenizer.ts';

interface At {
  readonly line: CsvLine;
  readonly recordId: string;
}

/**
 * Turns tokenized lines into record tokens, reporting what does not fit the grammar. Reading stops
 * with a `PARSE_STRUCTURE` error at the line whose record could make the tree pass `maxNodes`
 * (Q-122, Q-183); the records before it stay.
 */
export class CsvRecordReader {
  readonly #dialect: CsvDialect;
  readonly #issues: IssueLog;
  readonly #maxNodes: number;
  readonly #unit: 'line' | 'row';

  /** `unit` names a source line in issues: CSV lines carry a byte offset, xlsx rows (WP-705) none. */
  constructor(
    dialect: CsvDialect,
    issues: IssueLog,
    maxNodes = MAX_TREE_NODES,
    unit: 'line' | 'row' = 'line',
  ) {
    this.#dialect = dialect;
    this.#issues = issues;
    this.#maxNodes = maxNodes;
    this.#unit = unit;
  }

  /** Where `line` sits: its number, and its byte offset for CSV. */
  #at(line: CsvLine): { segment: number; offset?: number } {
    return this.#unit === 'line'
      ? { segment: line.line, offset: line.offset }
      : { segment: line.line };
  }

  #name(line: CsvLine): string {
    return `${this.#unit === 'line' ? 'Line' : 'Row'} ${line.line}`;
  }

  *records(lines: Iterable<CsvLine>): Generator<RecordToken> {
    // SPEC-Q-183: each token counts the most nodes it can add, groups it opens included.
    const nodes = new NodeBound(this.#dialect.nodeBound, this.#maxNodes);
    let first = true;
    for (const line of lines) {
      if (first && this.#dialect.header) {
        // SPEC-Q-158 point 1: the header row is skipped unchecked.
        first = false;
        continue;
      }
      first = false;
      const token = this.#record(line);
      if (token === undefined) continue;
      if (!nodes.take(token.id)) {
        const where =
          this.#unit === 'line' ? `Line ${line.line}, byte ${line.offset}` : `Row ${line.line}`;
        const rest = this.#unit === 'line' ? 'input' : 'sheet';
        this.#issues.keep({
          code: 'PARSE_STRUCTURE',
          severity: 'error',
          message: `${where} makes the tree hold more than ${nodes.max} nodes; the rest of the ${rest} is not read`,
          ...this.#at(line),
        });
        return;
      }
      yield token;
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
        message: `${this.#name(line)} has no record id in column ${column}`,
        ...this.#at(line),
      });
      return undefined;
    }
    const def = this.#dialect.records[id];
    const defs = def?.fields ?? [];
    const at: At = { line, recordId: id };
    const fields: Record<string, FieldValue> = {};
    // By key, so a sparse row (xlsx, WP-705) costs its cells present, not its last column.
    for (const key of Object.keys(line.cells)) {
      const j = Number(key);
      const cell = line.cells[j] as string;
      if (cell === '') continue;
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
        continue;
      }
      this.#field(fields, field, cell, at);
    }
    return { id, fields, ...this.#at(line) };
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
      message: `${message} (${this.#unit} ${at.line.line})`,
      recordId: at.recordId,
      field,
      ...this.#at(at.line),
    });
  }
}

/** Index of the last non-empty item, -1 when all are empty. */
export function lastPresent(items: readonly string[]): number {
  for (let i = items.length - 1; i >= 0; i--) if (items[i] !== '') return i;
  return -1;
}
