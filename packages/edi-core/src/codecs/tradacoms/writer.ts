// TRADACOMS writer (section 9 "TRADACOMS", REQ-GRM-010): numbers the MHD message references 1..n
// in each transmission, fills the MTR segment counts and the END message count, releases the
// special characters, omits trailing empty elements and components, and writes no line breaks.
// A character outside the grammar's charset is `FIELD_INVALID` (REQ-GRM-009).
// `writeTradacomsTransmission` (WP-703b, Q-895) writes one transmission from messages that each
// carry their own grammar.
import { SpurError } from '@spur/domain';
import type { Field, GrammarDocument } from '@spur/grammar';
import iconv from 'iconv-lite';
import { findUnencodable } from '../../charset/codec.ts';
import type { Charset } from '../../charset/table.ts';
import type { CodecGrammar, WriteResult } from '../../codec.ts';
import type { FieldValue, Node } from '../../tree/types.ts';
import { IssueLog } from '../issue-log.ts';
import { fieldIdAt, positionOf, type RecordDefs, recordDefs } from '../x12/fields.ts';
import { escapeValue } from './syntax.ts';
import { tradacomsCharset } from './tokenizer.ts';

export interface Out {
  readonly node: Node;
  readonly path: string;
  /** Element values by 0-based position. */
  readonly values: Array<FieldValue | undefined>;
}

/**
 * Record nodes in document order with their node paths under `prefix`; groups and the root are
 * containers.
 */
function flatten(root: Node, prefix = ''): Array<{ node: Node; path: string }> {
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
  walk(root, prefix);
  return out;
}

export class TradacomsWriter {
  /** At most 1,000 issues, then one summary (Q-183); shared by the writers of a transmission. */
  readonly #log: IssueLog;
  readonly #defs: RecordDefs;
  readonly #charset: Charset;

  constructor(grammar: GrammarDocument, log = new IssueLog()) {
    this.#defs = recordDefs(grammar);
    this.#charset = tradacomsCharset(grammar);
    this.#log = log;
  }

  write(tree: Node): WriteResult {
    const records = this.records(tree);
    fill(records);
    return { bytes: this.encode(records), issues: this.#log.issues };
  }

  /** The record segments under `root`, with element values by position, not yet counted. */
  records(root: Node, prefix = ''): Out[] {
    return flatten(root, prefix).map(({ node, path }) => this.#positional(node, path));
  }

  /** The segments in this writer's charset. */
  encode(records: readonly Out[]): Uint8Array {
    const text = records.map((out) => this.#segment(out)).join('');
    // Characters the charset cannot carry were reported above; iconv substitutes them here.
    return Uint8Array.from(iconv.encode(text, this.#charset.encoding, { addBOM: false }));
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

/** One message of a transmission and the grammar it is written with. */
export interface TradacomsMessageInput {
  readonly tree: Node;
  readonly grammar: CodecGrammar;
}

/** The envelope of a transmission: its STX, and whether one BAT..EOB wraps the messages. */
export interface TradacomsEnvelopeInput {
  /** Fields keyed by position (`STX05`, components `01`) or by the first grammar's field ids. */
  readonly stx: Node;
  /** Q-887: one empty BAT after STX and one empty EOB before END. */
  readonly batches?: boolean | undefined;
}

/**
 * One transmission (WP-703b, Q-895 option A point 3): STX, an optional BAT, each message written
 * with its own grammar, an optional EOB and END. MHD element 1 runs 1..n across the transmission,
 * each MTR counts its message and END counts every message (Q-825). The envelope segments use the
 * first message's grammar for their field names and charset; each message is encoded in its own
 * grammar's charset. Issues carry node paths under the message root (`WIDGET_1[2]/WID[1]`).
 */
export function writeTradacomsTransmission(
  envelope: TradacomsEnvelopeInput,
  messages: readonly TradacomsMessageInput[],
): WriteResult {
  const [first] = messages;
  if (first === undefined) throw new SpurError('INTERNAL', 'A transmission needs a message');
  const log = new IssueLog();
  const writers = new Map<GrammarDocument, TradacomsWriter>();
  const writerOf = (grammar: GrammarDocument): TradacomsWriter => {
    let writer = writers.get(grammar);
    if (writer === undefined) {
      writer = new TradacomsWriter(grammar, log);
      writers.set(grammar, writer);
    }
    return writer;
  };
  const outer = writerOf(first.grammar.grammar);
  const batch = (rec: 'BAT' | 'EOB'): Node[] => (envelope.batches === true ? [{ rec, f: {} }] : []);
  const parts: Array<{ writer: TradacomsWriter; records: Out[] }> = [];
  parts.push({
    writer: outer,
    records: outer.records({ rec: '', f: {}, c: [envelope.stx, ...batch('BAT')] }),
  });
  const seen = new Map<string, number>();
  for (const { tree, grammar } of messages) {
    const n = (seen.get(tree.rec) ?? 0) + 1;
    seen.set(tree.rec, n);
    const writer = writerOf(grammar.grammar);
    parts.push({ writer, records: writer.records(tree, `${tree.rec}[${n}]`) });
  }
  parts.push({
    writer: outer,
    records: outer.records({ rec: '', f: {}, c: [...batch('EOB'), { rec: 'END', f: {} }] }),
  });
  fill(parts.flatMap((part) => part.records));
  const chunks = parts.map(({ writer, records }) => writer.encode(records));
  const bytes = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return { bytes, issues: log.issues };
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
