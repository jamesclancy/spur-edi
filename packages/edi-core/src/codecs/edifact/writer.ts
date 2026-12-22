// Serializes trees as EDIFACT (REQ-GRM-010): fields by grammar position, separators escaped with
// the release character, trailing empty elements, repetitions and components left out, UNT, UNE
// and UNZ counts filled, characters outside the charset reported as FIELD_INVALID (REQ-GRM-009).
import type { Field, GrammarDocument, RecordDef, SubField } from '@spur/grammar';
import iconv from 'iconv-lite';
import { type Charset, findUnencodable } from '../../charset/index.ts';
import type { Issue } from '../../issues/index.ts';
import type { FieldValue, Node } from '../../tree/types.ts';
import { IssueLog } from '../issue-log.ts';
import { convertMark } from './records.ts';
import {
  EDIFACT_LIMITS,
  type EdifactDecimalMark,
  type EdifactSeparators,
  serviceChars,
} from './syntax.ts';

/** Element values by position: repetitions of components, before escaping. */
export type Elements = string[][][];

interface Location {
  readonly recordId: string;
  readonly nodePath: string;
}

// SPEC-Q-171: positional keys `_<n>` are written back at position n.
const POSITIONAL = /^_([1-9]\d*)$/;
const REPEATED = /^(.+)\[([1-9]\d*)\]$/;

/** Joins escaped values into segments with one set of separators and one charset. */
export class SegmentWriter {
  /** At most 1,000 issues, then one summary (Q-183). */
  readonly #log = new IssueLog();

  get issues(): Issue[] {
    return this.#log.issues;
  }

  readonly #seps: EdifactSeparators;
  readonly #charset: Charset;
  readonly #special: ReadonlySet<string>;
  readonly #release: string | undefined;

  constructor(seps: EdifactSeparators, charset: Charset) {
    this.#seps = seps;
    this.#charset = charset;
    this.#special = new Set(serviceChars(seps));
    this.#release = seps.release;
  }

  get decimal(): EdifactDecimalMark {
    return this.#seps.decimal;
  }

  /** One segment, terminator included. */
  segment(tag: string, elements: Elements, at: Location, fields: readonly string[] = []): string {
    const texts = trimTrailing(
      elements.map((reps) =>
        trimTrailing(
          reps.map((c) => trimTrailing(c, isBlank)),
          isBlankRep,
        ),
      ),
      isBlankRep,
    );
    const out = [tag];
    texts.forEach((reps, p) => {
      const field = fields[p] ?? `_${p + 1}`;
      let written = reps;
      if (reps.length > 1 && this.#seps.repetition === undefined) {
        this.#issue(at, field, `has repetitions but the interchange has no repetition separator`);
        written = reps.slice(0, 1);
      }
      out.push(
        written
          .map((comps) =>
            comps.map((value) => this.#escape(value, at, field)).join(this.#seps.component),
          )
          .join(this.#seps.repetition ?? ''),
      );
    });
    return out.join(this.#seps.element) + this.#seps.segment;
  }

  /** Encodes `text`, which holds only escaped values and service characters. */
  encode(text: string): Uint8Array {
    return Uint8Array.from(iconv.encode(text, this.#charset.encoding));
  }

  #escape(value: string, at: Location, field: string): string {
    let text = value;
    const bad = findUnencodable(value, this.#charset);
    if (bad.length > 0) {
      this.#issue(at, field, `holds a character outside ${this.#charset.id}`);
      const chars = new Set(bad.map((issue) => issue.character));
      text = [...value].map((c) => (chars.has(c) ? '?' : c)).join('');
    }
    let out = '';
    let dropped = false;
    for (const c of text) {
      if (!this.#special.has(c)) out += c;
      else if (this.#release !== undefined) out += this.#release + c;
      else dropped = true;
    }
    if (dropped) {
      this.#issue(at, field, 'holds a service character and there is no release character');
    }
    return out;
  }

  #issue(at: Location, field: string, problem: string): void {
    this.#log.push({
      code: 'FIELD_INVALID',
      severity: 'error',
      message: `Field ${field} of record ${at.recordId} ${problem}`,
      recordId: at.recordId,
      nodePath: at.nodePath,
      field,
    });
  }

  /** An issue about a field the grammar does not define, so it cannot be placed. */
  undefinedField(at: Location, field: string): void {
    this.#log.push({
      code: 'SERIALIZE_INVALID',
      severity: 'error',
      message: `Field ${field} of record ${at.recordId} has no position in the grammar and is not written`,
      recordId: at.recordId,
      nodePath: at.nodePath,
      field,
    });
  }
}

const isBlank = (value: string): boolean => value === '';
const isBlankRep = (rep: readonly unknown[]): boolean => rep.length === 0;

/** Drops trailing blank items; an array whose items are all blank becomes empty. */
function trimTrailing<T>(items: T[], blank: (item: T) => boolean): T[] {
  let end = items.length;
  while (end > 0 && blank(items[end - 1] as T)) end--;
  return end === items.length ? items : items.slice(0, end);
}

/** Writes the record nodes of one message tree with a segment writer. */
export class MessageWriter {
  readonly #records: Readonly<Record<string, RecordDef>>;
  readonly #writer: SegmentWriter;
  readonly #grammarMark: EdifactDecimalMark;

  constructor(grammar: GrammarDocument, writer: SegmentWriter) {
    this.#records = grammar.records ?? {};
    this.#writer = writer;
    this.#grammarMark = grammar.syntax?.decimalMark === ',' ? ',' : '.';
  }

  /**
   * The message as text, with the UNT segment count filled (and the UNT reference taken from the
   * UNH when unset); a missing UNT is appended. Returns the segment count too.
   */
  message(tree: Node): { text: string; segments: number } {
    const records = flatten(tree);
    if (records.at(-1)?.node.rec !== 'UNT')
      records.push({ node: { rec: 'UNT', f: {} }, path: 'UNT[1]' });
    const unh = records.find((r) => r.node.rec === 'UNH')?.node;
    const unhRef = unh === undefined ? undefined : this.#value(unh, 0);
    let text = '';
    records.forEach(({ node, path }, i) => {
      let record = node;
      if (i === records.length - 1) {
        const [countId = '0074', refId = '0062'] = (this.#records.UNT?.fields ?? []).map(
          (f) => f.id,
        );
        const f: Record<string, FieldValue> = { ...node.f, [countId]: String(records.length) };
        if (f[refId] === undefined && unhRef !== undefined) f[refId] = unhRef;
        record = { rec: node.rec, f };
      }
      text += this.record(record, path, this.#records[record.rec]);
    });
    return { text, segments: records.length };
  }

  /** The first value of field `index` of `node`, by the grammar. */
  #value(node: Node, index: number): string | undefined {
    const id = this.#records[node.rec]?.fields?.[index]?.id;
    const value = id === undefined ? undefined : node.f[id];
    return typeof value === 'string' ? value : undefined;
  }

  /** One record as a segment: grammar fields by position, positional `_<n>` keys after them. */
  record(node: Node, nodePath: string, def: RecordDef | undefined): string {
    const at = { recordId: node.rec, nodePath };
    const defs = def?.fields ?? [];
    const index = new Map(defs.map((field, i) => [field.id, i]));
    const elements: Elements = [];
    const names: string[] = defs.map((field) => field.id);
    for (const key of Object.keys(node.f)) {
      const value = node.f[key] as FieldValue;
      const repeated = REPEATED.exec(key);
      const base = repeated === null ? key : (repeated[1] as string);
      const rep = repeated === null ? 1 : Number(repeated[2]);
      const known = index.get(base);
      const pos = POSITIONAL.exec(base);
      const p = known ?? (pos === null ? -1 : Number(pos[1]) - 1);
      if (
        p < 0 ||
        (known === undefined && p < defs.length) ||
        p >= EDIFACT_LIMITS.maxElements ||
        rep > EDIFACT_LIMITS.maxRepetitions
      ) {
        this.#writer.undefinedField(at, key);
        continue;
      }
      names[p] ??= base;
      const field = defs[p];
      const reps = elements[p] ?? [];
      elements[p] = reps;
      if (typeof value === 'string') reps[rep - 1] = [this.#convert(value, field)];
      else if (Array.isArray(value))
        value.forEach((v, r) => {
          reps[r] = [this.#convert(v, field)];
        });
      else reps[rep - 1] = this.#components(value, field, at, key);
    }
    const filled: Elements = Array.from(elements, (reps) =>
      Array.from(reps ?? [], (comps) => comps ?? []),
    );
    return this.#writer.segment(node.rec, filled, at, names);
  }

  #components(
    value: Record<string, string>,
    field: Field | undefined,
    at: Location,
    key: string,
  ): string[] {
    const subs: readonly SubField[] = field?.composite ?? [];
    const comps: string[] = [];
    for (const [sub, text] of Object.entries(value)) {
      const known = subs.findIndex((s) => s.id === sub);
      const pos = POSITIONAL.exec(sub);
      const j = known !== -1 ? known : pos === null ? -1 : Number(pos[1]) - 1;
      if (j < 0 || (known === -1 && j < subs.length) || j >= EDIFACT_LIMITS.maxComponents) {
        this.#writer.undefinedField(at, `${key}.${sub}`);
        continue;
      }
      comps[j] = this.#convert(text, subs[j]);
    }
    return Array.from(comps, (c) => c ?? '');
  }

  #convert(value: string, field: { type?: string } | undefined): string {
    return field?.type === 'R'
      ? convertMark(value, this.#grammarMark, this.#writer.decimal)
      : value;
  }
}

interface PlacedRecord {
  readonly node: Node;
  readonly path: string;
}

/** The record nodes of a tree in order, with node paths; the root and group nodes are skipped. */
function flatten(tree: Node): PlacedRecord[] {
  const out: PlacedRecord[] = [];
  const stack: Array<{
    nodes: readonly Node[];
    i: number;
    path: string;
    seen: Map<string, number>;
  }> = [{ nodes: tree.c ?? [], i: 0, path: '', seen: new Map() }];
  while (stack.length > 0) {
    const top = stack.at(-1) as (typeof stack)[number];
    const node = top.nodes[top.i++];
    if (node === undefined) {
      stack.pop();
      continue;
    }
    const n = (top.seen.get(node.rec) ?? 0) + 1;
    top.seen.set(node.rec, n);
    const step = `${node.rec}[${n}]`;
    const path = top.path === '' ? step : `${top.path}/${step}`;
    if (node.c === undefined) out.push({ node, path });
    else stack.push({ nodes: node.c, i: 0, path, seen: new Map() });
  }
  return out;
}
