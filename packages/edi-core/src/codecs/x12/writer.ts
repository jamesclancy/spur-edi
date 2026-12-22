// X12 writer (REQ-GRM-010): lays out ISA at its fixed width, fills the envelope counts and
// trailer control numbers, and omits trailing empty elements and components. X12 has no release
// character, so a value holding a separator cannot be written and is `FIELD_INVALID`, as is a
// character outside the selected X12 character set (REQ-GRM-009).
import type { Field, GrammarDocument } from '@spur/grammar';
import iconv from 'iconv-lite';
import { findUnencodable } from '../../charset/codec.ts';
import { type Charset, resolveCharset } from '../../charset/table.ts';
import type { WriteResult } from '../../codec.ts';
import type { Issue } from '../../issues/index.ts';
import type { FieldValue, Node } from '../../tree/types.ts';
import { IssueLog } from '../issue-log.ts';
import { fieldIdAt, positionOf, type RecordDefs, recordDefs } from './fields.ts';
import {
  DEFAULT_X12_SEPARATORS,
  hasRepetitionSeparator,
  ISA_WIDTHS,
  ISA11,
  ISA12,
  ISA13,
  ISA16,
  type X12Separators,
} from './isa.ts';

/** One record node to write, with its node path for issue locations. */
interface Out {
  readonly node: Node;
  readonly path: string;
  /** Element values by 0-based position. */
  readonly values: Array<FieldValue | undefined>;
}

/** Separators for writing: explicit ones, then the grammar's, then `* : ~ ^`. */
export function writeSeparators(
  grammar: GrammarDocument,
  override: Partial<X12Separators> = {},
): Required<X12Separators> {
  const g = grammar.syntax?.separators ?? {};
  return {
    element: override.element ?? g.element ?? DEFAULT_X12_SEPARATORS.element,
    component: override.component ?? g.component ?? DEFAULT_X12_SEPARATORS.component,
    segment: override.segment ?? g.segment ?? DEFAULT_X12_SEPARATORS.segment,
    repetition: override.repetition ?? g.repetition ?? DEFAULT_X12_SEPARATORS.repetition,
  };
}

/** Record nodes in document order with their node paths; groups and the root are containers. */
function flatten(root: Node): Array<{ node: Node; path: string }> {
  const out: Array<{ node: Node; path: string }> = [];
  const walk = (node: Node, path: string): void => {
    const seen = new Map<string, number>();
    for (const child of node.c ?? []) {
      const n = (seen.get(child.rec) ?? 0) + 1;
      seen.set(child.rec, n);
      const childPath = `${path === '' ? '' : `${path}/`}${child.rec}[${n}]`;
      if (child.c === undefined) out.push({ node: child, path: childPath });
      else walk(child, childPath);
    }
  };
  walk(root, '');
  return out;
}

const text = (value: FieldValue | undefined): string => (typeof value === 'string' ? value : '');

export class X12Writer {
  /** At most 1,000 issues, then one summary (Q-183). */
  readonly #log = new IssueLog();

  get issues(): Issue[] {
    return this.#log.issues;
  }

  readonly #defs: RecordDefs;
  readonly #seps: Required<X12Separators>;
  readonly #charset: Charset;
  readonly #reserved: string;

  constructor(grammar: GrammarDocument, separators: Partial<X12Separators> = {}) {
    this.#defs = recordDefs(grammar);
    this.#seps = writeSeparators(grammar, separators);
    this.#charset = resolveCharset(grammar.syntax?.charset);
    const s = this.#seps;
    this.#reserved = s.element + s.component + s.segment + s.repetition;
  }

  write(tree: Node): WriteResult {
    const records = flatten(tree).map(({ node, path }) => this.#positional(node, path));
    this.#fill(records);
    const parts: string[] = [];
    for (const record of records) {
      parts.push(
        record.node.rec === 'ISA' ? this.#isa(record) : this.#segment(record),
        this.#seps.segment,
      );
    }
    // Characters the charset cannot carry were reported above; iconv substitutes them here.
    const bytes = Uint8Array.from(iconv.encode(parts.join(''), this.#charset.encoding));
    return { bytes, issues: this.issues };
  }

  /** The node's fields by element position. */
  #positional(node: Node, path: string): Out {
    const defs = this.#defs.get(node.rec);
    const values: Array<FieldValue | undefined> = [];
    for (const [key, value] of Object.entries(node.f)) {
      const n = positionOf(defs, node.rec, key);
      if (n === undefined) {
        this.#invalid(
          `Field ${key} has no element position in record ${node.rec}`,
          node.rec,
          path,
          key,
        );
        continue;
      }
      values[n - 1] = value;
    }
    return { node, path, values };
  }

  /**
   * Fills `SE01` (segments from ST to SE), `GE01` (transaction sets), `IEA01` (groups), and the
   * trailer control numbers from their headers: `SE02` from `ST02`, `GE02` from `GS06` and `IEA02`
   * from `ISA13`.
   */
  #fill(records: readonly Out[]): void {
    let isa: { out: Out; groups: number } | undefined;
    let gs: { out: Out; documents: number } | undefined;
    let st: { out: Out; segments: number } | undefined;
    for (const out of records) {
      if (st !== undefined) st.segments++;
      switch (out.node.rec) {
        case 'ISA':
          isa = { out, groups: 0 };
          break;
        case 'GS':
          if (isa !== undefined) isa.groups++;
          gs = { out, documents: 0 };
          break;
        case 'ST':
          if (gs !== undefined) gs.documents++;
          st = { out, segments: 1 };
          break;
        case 'SE':
          if (st !== undefined) {
            out.values[0] = String(st.segments);
            out.values[1] = st.out.values[1];
          }
          st = undefined;
          break;
        case 'GE':
          if (gs !== undefined) {
            out.values[0] = String(gs.documents);
            out.values[1] = gs.out.values[5];
          }
          gs = undefined;
          break;
        case 'IEA':
          if (isa !== undefined) {
            out.values[0] = String(isa.groups);
            out.values[1] = this.#controlNumber(isa.out);
          }
          isa = undefined;
          break;
      }
    }
  }

  /** ISA13 as nine digits (REQ-ENV-003). */
  #controlNumber(isa: Out): string {
    const value = text(isa.values[ISA13 - 1]);
    return /^\d{1,9}$/.test(value) ? value.padStart(9, '0') : value;
  }

  /** The fixed-width ISA: every element padded to its width, separators from the writer. */
  #isa(out: Out): string {
    const defs = this.#defs.get('ISA');
    const version = text(out.values[ISA12 - 1]);
    const parts = ['ISA'];
    ISA_WIDTHS.forEach((width, i) => {
      const n = i + 1;
      let value = text(out.values[i]);
      if (n === ISA11 && hasRepetitionSeparator(version)) value = this.#seps.repetition;
      else if (n === ISA11 && value === '') value = 'U';
      else if (n === ISA16) value = this.#seps.component;
      else if (n === ISA13) value = this.#controlNumber(out);
      const field = fieldIdAt(defs, 'ISA', n);
      if (n === ISA13 && !/^\d{9}$/.test(value)) {
        this.#invalid(
          'ISA13 must be a control number of at most nine digits',
          'ISA',
          out.path,
          field,
        );
      } else if (value.length > width) {
        this.#invalid(
          `ISA element ${n} is longer than its fixed width of ${width}`,
          'ISA',
          out.path,
          field,
        );
      }
      if (n !== ISA11 && n !== ISA16) this.#check(value, 'ISA', out.path, field);
      parts.push(value.padEnd(width, ' '));
    });
    return parts.join(this.#seps.element);
  }

  #segment(out: Out): string {
    const { rec } = out.node;
    const defs = this.#defs.get(rec);
    const elements = Array.from(out.values, (value, i) =>
      this.#element(value, defs?.[i], rec, out.path, fieldIdAt(defs, rec, i + 1)),
    );
    while (elements.length > 0 && elements.at(-1) === '') elements.pop();
    return [rec, ...elements].join(this.#seps.element);
  }

  #element(
    value: FieldValue | undefined,
    def: Field | undefined,
    rec: string,
    path: string,
    field: string,
  ): string {
    if (value === undefined) return '';
    if (typeof value === 'string') return this.#check(value, rec, path, field);
    if (Array.isArray(value)) {
      // Repetitions written as read; a repeated composite keeps its component separators.
      return value
        .map((item) => this.#check(item, rec, path, field, this.#seps.component))
        .join(this.#seps.repetition);
    }
    const subs = (def !== undefined && 'composite' in def ? def.composite : undefined) ?? [];
    const components: string[] = [];
    for (const [key, sub] of Object.entries(value)) {
      const index = subs.findIndex((s) => s.id === key);
      const n = index >= 0 ? index + 1 : /^\d{2}$/.test(key) ? Number(key) : 0;
      if (n < 1) {
        this.#invalid(
          `Component ${key} has no position in field ${field}`,
          rec,
          path,
          `${field}.${key}`,
        );
        continue;
      }
      components[n - 1] = this.#check(sub, rec, path, `${field}.${key}`);
    }
    const parts = Array.from(components, (c) => c ?? '');
    while (parts.length > 0 && parts.at(-1) === '') parts.pop();
    return parts.join(this.#seps.component);
  }

  /** Reports separators and characters outside the charset in `value`; returns it unchanged. */
  #check(value: string, rec: string, path: string, field: string, allow = ''): string {
    for (const char of this.#reserved) {
      if (!allow.includes(char) && value.includes(char)) {
        this.#invalid(
          `Field ${field} holds a separator character, which X12 cannot escape`,
          rec,
          path,
          field,
        );
        return value;
      }
    }
    const bad = findUnencodable(value, this.#charset)[0];
    if (bad !== undefined) {
      this.#invalid(`Field ${field}: ${bad.message}`, rec, path, field);
    }
    return value;
  }

  #invalid(message: string, recordId: string, nodePath: string, field: string): void {
    this.#log.push({
      code: 'FIELD_INVALID',
      severity: 'error',
      message,
      recordId,
      nodePath,
      field,
    });
  }
}
