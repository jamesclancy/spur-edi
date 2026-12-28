// The CSV writer. Canonical output (REQ-GRM-006): CRLF after every line, the last one included
// (RFC 4180, SPEC-Q-158 point 2); a cell is quoted only when it holds the delimiter, the quote
// character, CR or LF, with quotes doubled; trailing empty columns and components are omitted
// (REQ-GRM-010); `N` and `R` values are formatted through WP-103 with the grammar's decimal mark.
import { SpurError } from '@spur/domain';
import type { Field, SubField } from '@spur/grammar';
import { encode, findUnencodable, leadingBomIssue } from '../../charset/index.ts';
import { formatNumeric, parseNumeric } from '../../decimal/index.ts';
import type { Issue } from '../../issues/index.ts';
import type { FieldValue, Node } from '../../tree/types.ts';
import { IssueLog } from '../issue-log.ts';
import { CSV_EXTRA_PREFIX, type CsvDialect } from './dialect.ts';
import { lastPresent } from './reader.ts';

/** The canonical line ending. */
export const CSV_LINE_END = '\r\n';

interface Location {
  readonly recordId: string;
  readonly nodePath: string;
  readonly field?: string;
}

/** One row a tree writes: the header row has no record id. */
export interface CsvRow {
  /** Cell texts, formatted, trailing empty ones dropped; empty for a record with no values. */
  readonly cells: readonly string[];
  readonly recordId?: string;
  readonly nodePath?: string;
}

const EXTRA_KEY = new RegExp(`^${CSV_EXTRA_PREFIX}([1-9]\\d*)$`);

function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Writes a tree as CSV text, then encodes it in the grammar's charset (REQ-GRM-009). */
export class CsvWriter {
  /** At most 1,000 issues, then one summary (Q-183). */
  readonly #log = new IssueLog();

  get issues(): Issue[] {
    return this.#log.issues;
  }

  readonly #dialect: CsvDialect;
  readonly #rows: CsvRow[] = [];
  readonly #lines: string[] = [];
  #charsetProblem = false;

  constructor(dialect: CsvDialect) {
    this.#dialect = dialect;
  }

  /** The rows of `tree`, the header row first when the grammar has one (the xlsx writer, WP-705). */
  rows(tree: Node): CsvRow[] {
    const { header, headerRecord, records } = this.#dialect;
    if (header) {
      // SPEC-Q-158 point 1: the header row names the first structure record's fields.
      const ids = (headerRecord === undefined ? [] : (records[headerRecord]?.fields ?? [])).map(
        (f) => f.id,
      );
      this.#rows.push({ cells: ids });
    }
    this.#container(tree, '');
    return this.#rows;
  }

  write(tree: Node): Uint8Array {
    for (const { cells, recordId, nodePath } of this.rows(tree)) {
      if (recordId === undefined) this.#line(cells, undefined);
      // SPEC-Q-158 point 5: a record with no values is written as `""` so it stays a line.
      else if (cells.length === 0) {
        this.#lines.push(`${this.#dialect.quote}${this.#dialect.quote}${CSV_LINE_END}`);
      } else this.#line(cells, { recordId, nodePath: nodePath ?? '' });
    }
    const text = this.#lines.join('');
    const encoded = encode(text, this.#dialect.charset);
    if (encoded.ok && !this.#charsetProblem) return encoded.bytes;
    if (!this.#charsetProblem && !encoded.ok) {
      // Only the delimiter, quote or a header field id can be left: report the first one.
      const first = encoded.issues[0];
      this.#log.push({ code: 'FIELD_INVALID', severity: 'error', message: first?.message ?? '' });
    }
    // Characters outside the charset are reported, never replaced (REQ-GRM-009).
    return new Uint8Array(0);
  }

  #container(node: Node, path: string): void {
    const seen = new Map<string, number>();
    for (const child of node.c ?? []) {
      const n = (seen.get(child.rec) ?? 0) + 1;
      seen.set(child.rec, n);
      const childPath = path === '' ? `${child.rec}[${n}]` : `${path}/${child.rec}[${n}]`;
      if (child.c === undefined) this.#record(child, childPath);
      else this.#container(child, childPath);
    }
  }

  #record(node: Node, nodePath: string): void {
    const defs = this.#dialect.records[node.rec]?.fields ?? [];
    const cells: string[] = [];
    const known = new Set<string>();
    defs.forEach((def, j) => {
      known.add(def.id);
      const at = { recordId: node.rec, nodePath, field: def.id };
      cells[j] = this.#cell(def, node.f, at, known);
    });
    for (const [key, value] of Object.entries(node.f)) {
      if (known.has(key)) continue;
      const extra = EXTRA_KEY.exec(key);
      const column = extra === null ? undefined : Number(extra[1]) - 1;
      if (column !== undefined && column >= defs.length && typeof value === 'string') {
        cells[column] = value;
        continue;
      }
      this.#log.push({
        code: 'SERIALIZE_INVALID',
        severity: 'error',
        message: `Field ${key} is not defined for record ${node.rec} and has no CSV column; not written`,
        recordId: node.rec,
        nodePath,
        field: key,
      });
    }
    const column = this.#dialect.recordIdColumn;
    // The record id column always holds the node's record id.
    if (column !== undefined) cells[column - 1] = node.rec;
    const filled = Array.from(cells, (cell) => cell ?? '');
    this.#rows.push({
      cells: filled.slice(0, lastPresent(filled) + 1),
      recordId: node.rec,
      nodePath,
    });
  }

  #line(cells: readonly string[], at: Location | undefined): void {
    const { delimiter, quote } = this.#dialect;
    const first = this.#lines.length === 0;
    const out = cells.map((cell, j) => {
      if (at !== undefined)
        this.#checkCharset(cell, { ...at, field: `${j + 1}` }, first && j === 0);
      const needsQuotes =
        cell.includes(delimiter) ||
        cell.includes(quote) ||
        cell.includes('\n') ||
        cell.includes('\r');
      return needsQuotes ? `${quote}${cell.replaceAll(quote, quote + quote)}${quote}` : cell;
    });
    this.#lines.push(out.join(delimiter) + CSV_LINE_END);
  }

  /** `starts` is true for the first cell of the document, where a U+FEFF reads back as a BOM. */
  #checkCharset(cell: string, at: Location, starts: boolean): void {
    const problems = findUnencodable(cell, this.#dialect.charset);
    // SPEC-Q-209: a leading U+FEFF is reported, never written as bytes read back as a BOM.
    const bom = starts ? leadingBomIssue(cell, this.#dialect.charset) : undefined;
    if (bom !== undefined) problems.unshift(bom);
    if (problems.length === 0) return;
    this.#charsetProblem = true;
    for (const problem of problems) {
      this.#log.push({
        code: 'FIELD_INVALID',
        severity: 'error',
        message: `${problem.message} in column ${at.field} of record ${at.recordId}`,
        recordId: at.recordId,
        nodePath: at.nodePath,
      });
    }
  }

  /** The cell text of `def`, from its value or, for a repeated composite, its `id[n]` keys. */
  #cell(def: Field, f: Node['f'], at: Location, known: Set<string>): string {
    const value = own(f, def.id);
    if (def.composite === undefined) {
      if (value === undefined) return '';
      if (typeof value === 'string') return this.#typed(def, value, at);
      if (Array.isArray(value)) {
        return this.#join(
          value.map((item) => this.#typed(def, item, at)),
          this.#dialect.repetition,
          'repetition',
          at,
        );
      }
      return this.#badShape(at, 'a simple value');
    }
    const reps: FieldValue[] = [];
    for (const key of Object.keys(f)) {
      const match = /^(.*)\[([1-9]\d*)\]$/.exec(key);
      if (match === null || match[1] !== def.id) continue;
      known.add(key);
      reps[Number(match[2]) - 1] = f[key] as FieldValue;
    }
    if (reps.length === 0) {
      return value === undefined ? '' : this.#composite(def.composite, value, at);
    }
    const texts = Array.from(reps, (rep, r) =>
      rep === undefined
        ? ''
        : this.#composite(def.composite as SubField[], rep, {
            ...at,
            field: `${def.id}[${r + 1}]`,
          }),
    );
    return this.#join(texts, this.#dialect.repetition, 'repetition', at);
  }

  #composite(subs: readonly SubField[], value: FieldValue, at: Location): string {
    if (typeof value === 'string' || Array.isArray(value)) {
      return this.#badShape(at, 'a composite');
    }
    const parts: string[] = subs.map((sub) => {
      const text = own(value, sub.id);
      return text === undefined
        ? ''
        : this.#typed(sub, text, { ...at, field: `${at.field}.${sub.id}` });
    });
    const known = new Set(subs.map((s) => s.id));
    for (const [key, text] of Object.entries(value)) {
      if (known.has(key)) continue;
      const extra = EXTRA_KEY.exec(key);
      const k = extra === null ? undefined : Number(extra[1]) - 1;
      if (k !== undefined && k >= subs.length) {
        parts[k] = text;
        continue;
      }
      this.#log.push({
        code: 'SERIALIZE_INVALID',
        severity: 'error',
        message: `Component ${at.field}.${key} is not defined; not written`,
        recordId: at.recordId,
        nodePath: at.nodePath,
        field: `${at.field}.${key}`,
      });
    }
    return this.#join(
      Array.from(parts, (p) => p ?? ''),
      this.#dialect.component,
      'component',
      at,
    );
  }

  /**
   * Joins repetitions or components, trailing empty ones omitted (REQ-GRM-010). Without the
   * separator only the first item can be written. SPEC-Q-158 point 6: there is no release
   * character, so an item holding the separator is reported.
   */
  #join(
    items: readonly string[],
    separator: string | undefined,
    what: 'component' | 'repetition',
    at: Location,
  ): string {
    const used = items.slice(0, lastPresent(items) + 1);
    if (separator === undefined) {
      if (used.length > 1) {
        this.#log.push({
          code: 'FIELD_INVALID',
          severity: 'error',
          message: `Field ${at.field} has more than one ${what} but the grammar sets no ${what} separator; only the first is written`,
          ...at,
        });
      }
      return used[0] ?? '';
    }
    if (used.some((item) => item.includes(separator))) {
      this.#log.push({
        code: 'FIELD_INVALID',
        severity: 'error',
        message: `Field ${at.field} holds the ${what} separator, which CSV cannot escape`,
        ...at,
      });
    }
    return used.join(separator);
  }

  #badShape(at: Location, expected: string): string {
    this.#log.push({
      code: 'SERIALIZE_INVALID',
      severity: 'error',
      message: `Field ${at.field} of record ${at.recordId} must be ${expected}; not written`,
      ...at,
    });
    return '';
  }

  /** `N` and `R` values go through WP-103 formatting; others are written as they are. */
  #typed(def: { type?: string; decimals?: number; min?: number }, text: string, at: Location) {
    if ((def.type !== 'N' && def.type !== 'R') || text === '') return text;
    const spec = {
      ...(def.decimals === undefined ? {} : { decimals: def.decimals }),
      ...(def.min === undefined ? {} : { min: def.min }),
      decimalMark: this.#dialect.decimalMark,
    };
    try {
      return formatNumeric(def.type, parseNumeric(def.type, text, spec), spec);
    } catch (error) {
      if (!(error instanceof SpurError) || error.code !== 'FIELD_INVALID') throw error;
      this.#log.push({
        code: 'FIELD_INVALID',
        severity: 'error',
        message: `Field ${at.field} of type ${def.type} is not a valid number; written unchanged`,
        ...at,
      });
      return text;
    }
  }
}
