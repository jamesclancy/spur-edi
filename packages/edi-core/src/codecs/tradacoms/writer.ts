// TRADACOMS writer (section 9 "TRADACOMS", REQ-GRM-010): numbers the MHD message references 1..n
// in each transmission, fills the MTR segment counts and the END message count, releases the
// special characters, omits trailing empty elements and components, and writes no line breaks.
// A character outside the grammar's charset is `FIELD_INVALID` (REQ-GRM-009).
import type { Field, GrammarDocument } from '@spur/grammar';
import iconv from 'iconv-lite';
import { findUnencodable } from '../../charset/codec.ts';
import type { Charset } from '../../charset/table.ts';
import type { WriteResult } from '../../codec.ts';
import type { FieldValue, Node } from '../../tree/types.ts';
import { IssueLog } from '../issue-log.ts';
import { fieldIdAt, positionOf, type RecordDefs, recordDefs } from '../x12/fields.ts';
import { escapeValue } from './syntax.ts';
import { tradacomsCharset } from './tokenizer.ts';

interface Out {
  readonly node: Node;
  readonly path: string;
  /** Element values by 0-based position. */
  readonly values: Array<FieldValue | undefined>;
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

export class TradacomsWriter {
  /** At most 1,000 issues, then one summary (Q-183). */
  readonly #log = new IssueLog();
  readonly #defs: RecordDefs;
  readonly #charset: Charset;

  constructor(grammar: GrammarDocument) {
    this.#defs = recordDefs(grammar);
    this.#charset = tradacomsCharset(grammar);
  }

  write(tree: Node): WriteResult {
    const records = flatten(tree).map(({ node, path }) => this.#positional(node, path));
    fill(records);
    const text = records.map((out) => this.#segment(out)).join('');
    // Characters the charset cannot carry were reported above; iconv substitutes them here.
    const bytes = Uint8Array.from(iconv.encode(text, this.#charset.encoding, { addBOM: false }));
    return { bytes, issues: this.#log.issues };
  }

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
      } else {
        values[n - 1] = value;
      }
    }
    return { node, path, values };
  }

  #segment(out: Out): string {
    const { rec } = out.node;
    const defs = this.#defs.get(rec);
    const elements = Array.from(out.values, (value, i) =>
      this.#element(value, defs?.[i], out, fieldIdAt(defs, rec, i + 1)),
    );
    while (elements.length > 0 && elements.at(-1) === '') elements.pop();
    return `${rec}=${elements.join('+')}'`;
  }

  #element(value: FieldValue | undefined, def: Field | undefined, out: Out, field: string): string {
    if (value === undefined) return '';
    if (typeof value === 'string') return this.#text(value, out, field);
    if (Array.isArray(value)) {
      this.#invalid(
        `Field ${field} repeats, which TRADACOMS cannot carry`,
        out.node.rec,
        out.path,
        field,
      );
      return '';
    }
    const subs = (def !== undefined && 'composite' in def ? def.composite : undefined) ?? [];
    const components: string[] = [];
    for (const [key, sub] of Object.entries(value)) {
      const index = subs.findIndex((s) => s.id === key);
      const n = index >= 0 ? index + 1 : /^\d{2}$/.test(key) ? Number(key) : 0;
      if (n < 1) {
        const at = `${field}.${key}`;
        this.#invalid(
          `Component ${key} has no position in field ${field}`,
          out.node.rec,
          out.path,
          at,
        );
        continue;
      }
      components[n - 1] = this.#text(sub, out, `${field}.${key}`);
    }
    const parts = Array.from(components, (c) => c ?? '');
    while (parts.length > 0 && parts.at(-1) === '') parts.pop();
    return parts.join(':');
  }

  /** The value released for writing; characters outside the charset are reported. */
  #text(value: string, out: Out, field: string): string {
    const bad = findUnencodable(value, this.#charset)[0];
    if (bad !== undefined)
      this.#invalid(`Field ${field}: ${bad.message}`, out.node.rec, out.path, field);
    return escapeValue(value);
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

/**
 * MHD element 1 from the running message number of the transmission (Q-825), MTR element 1 from
 * the segments from MHD to MTR, both included, and END element 1 from the messages of the
 * transmission, batches and reconciliation message included.
 */
function fill(records: readonly Out[]): void {
  let messages = 0;
  let segments: number | undefined;
  for (const out of records) {
    if (segments !== undefined) segments++;
    switch (out.node.rec) {
      case 'STX':
        messages = 0;
        break;
      case 'MHD':
        messages++;
        segments = 1;
        out.values[0] = String(messages);
        break;
      case 'MTR':
        if (segments !== undefined) out.values[0] = String(segments);
        segments = undefined;
        break;
      case 'END':
        out.values[0] = String(messages);
        messages = 0;
        break;
    }
  }
}
