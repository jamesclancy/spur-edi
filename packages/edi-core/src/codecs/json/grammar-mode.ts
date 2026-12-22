// Grammar-driven JSON (section 9 "JSON field names as keys, records as objects or arrays"): the
// grammar's structure decides which members are records and groups, its records which are fields.
import type { ErrorSeverity } from '@spur/domain';
import type { Field, GrammarDocument, RecordDef, StructureNode } from '@spur/grammar';
import type { Issue } from '../../issues/index.ts';
import type { RecordToken } from '../../structure/tree-builder.ts';
import { MAX_TREE_NODES } from '../../tree/schema.ts';
import type { FieldValue, Node } from '../../tree/types.ts';
import { IssueLog } from '../issue-log.ts';
import { NodeBound, nodeBounds } from '../node-bound.ts';
import { JSON_NUMBER, type JsonObject, type JsonValue } from './reader.ts';
import type { OutValue } from './writer.ts';

type Members = Array<[string, OutValue]>;

const idOf = (node: StructureNode): string => node.record ?? node.group;
const maxOf = (node: StructureNode): number => node.max ?? 1;

/** Keys of `Node.f` that would reach `Object.prototype` (SPEC-Q-079). */
const RESERVED_KEY = '__proto__';

/** Node paths of the children of one container, counted the way `TreeBuilder` counts them. */
class PathContext {
  readonly #seen = new Map<string, number>();
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }

  /** Path the next child named `rec` gets. */
  next(rec: string): string {
    const step = `${rec}[${(this.#seen.get(rec) ?? 0) + 1}]`;
    return this.path === '' ? step : `${this.path}/${step}`;
  }

  /** Takes the next path for `rec`. */
  take(rec: string): string {
    const path = this.next(rec);
    this.#seen.set(rec, (this.#seen.get(rec) ?? 0) + 1);
    return path;
  }
}

/** Text of a JSON scalar; `undefined` for `null` and for arrays and objects. */
function scalarText(value: JsonValue): string | undefined {
  switch (value.kind) {
    case 'string':
      return value.value;
    case 'number':
      return value.text;
    case 'literal':
      return value.text === 'null' ? undefined : value.text;
    default:
      return undefined;
  }
}

const isScalar = (value: JsonValue): boolean => value.kind !== 'object' && value.kind !== 'array';

/**
 * Turns a parsed JSON document into record tokens in grammar order, so the shared structure
 * engine builds the tree (REQ-GRM-014). JSON member order does not matter on input.
 */
export class GrammarTokenizer {
  readonly records: RecordToken[] = [];
  readonly #log: IssueLog;
  readonly #records: Readonly<Record<string, RecordDef>>;
  readonly #structure: readonly StructureNode[];
  readonly #unknown: ErrorSeverity;
  /** SPEC-Q-183: the conservative node bound; past it no further record or issue is taken. */
  readonly #nodes: NodeBound;
  #stopped = false;

  /** `log` takes the issues, shared with the reader; `maxNodes` may only lower the tree cap. */
  constructor(grammar: GrammarDocument, log = new IssueLog(), maxNodes = MAX_TREE_NODES) {
    this.#log = log;
    this.#records = grammar.records ?? {};
    this.#structure = grammar.structure ?? [];
    this.#unknown = grammar.syntax?.strictness?.unknownRecord === 'warn' ? 'warning' : 'error';
    this.#nodes = new NodeBound(nodeBounds(this.#structure), maxNodes);
  }

  /** At most 1,000 issues, then the one that stopped reading, then one summary (Q-183). */
  get issues(): Issue[] {
    return this.#log.issues;
  }

  /** Adds a record token unless the tree it builds could pass the node cap (Q-122, Q-183). */
  #emit(token: RecordToken & { segment: number; offset: number }): void {
    if (this.#stopped) return;
    if (this.#nodes.take(token.id)) {
      this.records.push(token);
      return;
    }
    this.#stopped = true;
    this.#log.keep({
      code: 'PARSE_STRUCTURE',
      severity: 'error',
      message: `JSON at line ${token.segment}, byte ${token.offset} makes the tree hold more than ${this.#nodes.max} nodes; the rest is not read`,
      segment: token.segment,
      offset: token.offset,
    });
  }

  root(value: JsonValue): void {
    if (value.kind !== 'object') {
      this.#issue('error', 'The JSON root must be an object for a grammar-driven document', value);
      return;
    }
    this.#container(value, this.#structure, false, new PathContext(''), new Set(), new Set());
  }

  // SPEC-Q-122: a group instance is one object holding its first record's fields directly;
  // later children are members named by id; unknown members follow `unknownRecord`.
  /**
   * Emits the records of a container object. In a group instance (`merged`) the object also
   * holds the group's first record: its fields sit directly in the object (section 9 JSON).
   */
  #container(
    obj: JsonObject,
    seq: readonly StructureNode[],
    merged: boolean,
    ctx: PathContext,
    exclude: ReadonlySet<string>,
    claimed: Set<string>,
  ): void {
    const reserved = new Set([...exclude, ...seq.map(idOf)]);
    if (!merged) {
      // Unknown members of the root go out first, while the root is still the innermost open
      // container, so the structure engine keeps them in the root and not in the last group
      // instance (REQ-GRM-006). The writer puts them back after the known members.
      for (const [key, value] of obj.members) {
        if (!reserved.has(key)) this.#unknownMember(key, value, ctx);
      }
    }
    const head = seq[0];
    if (merged && head !== undefined) {
      if (head.group === undefined) this.#record(head.record, obj, ctx, reserved, claimed);
      else this.#group(head, obj, ctx, reserved, claimed);
    }
    for (const position of seq) {
      const id = idOf(position);
      const value = obj.members.get(id);
      if (value === undefined || claimed.has(id)) continue;
      claimed.add(id);
      for (const item of value.kind === 'array' ? value.items : [value]) {
        if (position.group === undefined) this.#record(position.record, item, ctx);
        else this.#group(position, item, ctx);
      }
    }
  }

  #group(
    position: StructureNode & { group: string },
    value: JsonValue,
    ctx: PathContext,
    exclude: ReadonlySet<string> = new Set(),
    claimed: Set<string> = new Set(),
  ): void {
    if (value.kind !== 'object') {
      this.#issue('error', `Group ${position.group} must be a JSON object`, value, {
        recordId: position.group,
        nodePath: ctx.next(position.group),
      });
      return;
    }
    const inner = new PathContext(ctx.take(position.group));
    this.#container(value, position.children, true, inner, exclude, claimed);
  }

  #record(
    id: string,
    value: JsonValue,
    ctx: PathContext,
    exclude?: ReadonlySet<string>,
    claimed?: Set<string>,
  ): void {
    if (value.kind !== 'object') {
      this.#issue('error', `Record ${id} must be a JSON object`, value, {
        recordId: id,
        nodePath: ctx.next(id),
      });
      return;
    }
    const nodePath = ctx.take(id);
    const defs = new Map((this.#records[id]?.fields ?? []).map((f) => [f.id, f]));
    const fields: Record<string, FieldValue> = {};
    for (const [key, member] of value.members) {
      const def = defs.get(key);
      if (def === undefined && exclude?.has(key)) continue;
      claimed?.add(key);
      const at = { recordId: id, nodePath, field: key };
      const converted =
        def === undefined ? this.#unknownField(key, member, at) : this.#field(def, member, at);
      if (converted !== undefined) setField(fields, key, converted);
    }
    this.#emit({ id, fields, segment: value.line, offset: value.offset });
  }

  #field(def: Field, value: JsonValue, at: Location): FieldValue | undefined {
    if (value.kind === 'literal' && value.text === 'null') return undefined;
    if (def.composite !== undefined) {
      if (value.kind !== 'object') {
        this.#issue('error', `Composite field ${def.id} must be a JSON object`, value, at);
        return undefined;
      }
      const subs = new Set(def.composite.map((s) => s.id));
      const out: Record<string, string> = {};
      for (const [key, member] of value.members) {
        const subAt = { ...at, field: `${def.id}.${key}` };
        if (!subs.has(key)) {
          this.#issue(
            this.#unknown,
            `Field ${def.id}.${key} is not defined in the grammar`,
            member,
            subAt,
          );
          if (key === RESERVED_KEY) continue;
        }
        const text = this.#scalar(member, subAt);
        if (text !== undefined) setField(out, key, text);
      }
      return out;
    }
    if (value.kind === 'array') {
      const out: string[] = [];
      for (const item of value.items) {
        const text = this.#scalar(item, at);
        if (text !== undefined) out.push(text);
      }
      return out;
    }
    return this.#scalar(value, at);
  }

  /** Text of a scalar field value; reports and drops arrays and objects. */
  #scalar(value: JsonValue, at: Location): string | undefined {
    if (!isScalar(value)) {
      this.#issue('error', `Field ${at.field} must be a JSON scalar here`, value, at);
      return undefined;
    }
    return scalarText(value);
  }

  /** An unknown member of a record object (REQ-GRM-004): reported, kept when representable. */
  #unknownField(key: string, value: JsonValue, at: Location): FieldValue | undefined {
    this.#issue(this.#unknown, `Field ${key} is not defined in the grammar`, value, at);
    return key === RESERVED_KEY ? undefined : genericValue(value);
  }

  /** An unknown member of the root or a group instance. Objects become unknown records. */
  #unknownMember(key: string, value: JsonValue, ctx: PathContext): void {
    const items = value.kind === 'array' ? value.items : [value];
    if (items.length > 0 && items.every((item) => item.kind === 'object')) {
      for (const item of items as JsonObject[]) {
        // The structure engine reports the unknown record itself, with its node path.
        ctx.take(key);
        const fields: Record<string, FieldValue> = {};
        for (const [name, member] of item.members) {
          const converted = name === RESERVED_KEY ? undefined : genericValue(member);
          if (converted === undefined) continue;
          setField(fields, name, converted);
        }
        this.#emit({ id: key, fields, segment: item.line, offset: item.offset });
      }
      return;
    }
    this.#issue(this.#unknown, `Member ${key} is not defined in the grammar structure`, value, {
      recordId: key,
      nodePath: ctx.next(key),
    });
  }

  #issue(severity: ErrorSeverity, message: string, at: JsonValue, location: Location = {}): void {
    if (this.#stopped) return;
    this.#log.push({
      code: 'PARSE_STRUCTURE',
      severity,
      message,
      ...location,
      segment: at.line,
      offset: at.offset,
    });
  }
}

interface Location {
  readonly recordId?: string;
  readonly nodePath?: string;
  readonly field?: string;
}

/** A field value from any JSON value that fits one: scalars, scalar arrays, flat objects. */
function genericValue(value: JsonValue): FieldValue | undefined {
  if (value.kind === 'array') {
    if (!value.items.every(isScalar)) return undefined;
    return value.items.map((item) => scalarText(item) ?? '');
  }
  if (value.kind === 'object') {
    const out: Record<string, string> = {};
    for (const [key, member] of value.members) {
      if (!isScalar(member)) return undefined;
      const text = scalarText(member);
      if (text !== undefined && key !== RESERVED_KEY) setField(out, key, text);
    }
    return out;
  }
  return scalarText(value);
}

/** Sets an own property, whatever its name. */
export function setField<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Writes a grammar-driven tree as an output value: grammar order, typed numbers (REQ-CON-005). */
export class GrammarWriter {
  /** At most 1,000 issues, then one summary (Q-183). */
  readonly #log = new IssueLog();
  readonly #records: Readonly<Record<string, RecordDef>>;
  readonly #structure: readonly StructureNode[];

  constructor(grammar: GrammarDocument) {
    this.#records = grammar.records ?? {};
    this.#structure = grammar.structure ?? [];
  }

  get issues(): Issue[] {
    return this.#log.issues;
  }

  root(tree: Node): OutValue {
    return { members: this.#container(tree, '', this.#structure, false) };
  }

  #container(node: Node, path: string, seq: readonly StructureNode[], merged: boolean): Members {
    const ctx = new PathContext(path);
    const out: Members = [];
    let children = node.c ?? [];
    const head = seq[0];
    const first = children[0];
    if (merged && head !== undefined && first !== undefined && first.rec === idOf(head)) {
      const firstPath = ctx.take(first.rec);
      out.push(
        ...(head.group === undefined
          ? this.#record(first, firstPath)
          : this.#container(first, firstPath, head.children, true)),
      );
      children = children.slice(1);
    }
    const byRec = new Map<string, Array<[Node, string]>>();
    for (const child of children) {
      const list = byRec.get(child.rec) ?? [];
      list.push([child, ctx.take(child.rec)]);
      byRec.set(child.rec, list);
    }
    for (const position of seq) {
      const id = idOf(position);
      const list = byRec.get(id);
      if (list === undefined) continue;
      byRec.delete(id);
      const values = list.map(
        ([child, childPath]): OutValue => ({
          members:
            position.group === undefined
              ? this.#record(child, childPath)
              : this.#container(child, childPath, position.children, true),
        }),
      );
      out.push([id, maxOf(position) > 1 || values.length > 1 ? values : (values[0] as OutValue)]);
    }
    for (const [rec, list] of byRec) {
      const values = list.map(([child]) => genericNode(child));
      out.push([rec, values.length > 1 ? values : (values[0] as OutValue)]);
    }
    return out;
  }

  #record(node: Node, nodePath: string): Members {
    const out: Members = [];
    const fields = this.#records[node.rec]?.fields ?? [];
    const known = new Set<string>();
    for (const def of fields) {
      known.add(def.id);
      const value = node.f[def.id];
      if (value === undefined || !Object.hasOwn(node.f, def.id)) continue;
      out.push([def.id, this.#field(def, value, { recordId: node.rec, nodePath, field: def.id })]);
    }
    for (const [key, value] of Object.entries(node.f)) {
      if (!known.has(key)) out.push([key, genericField(value)]);
    }
    return out;
  }

  #field(def: Field, value: FieldValue, at: Location): OutValue {
    if (typeof value === 'string') return this.#typed(def, value, at);
    if (Array.isArray(value)) return value.map((item) => this.#typed(def, item, at));
    const out: Members = [];
    const subs = def.composite ?? [];
    for (const sub of subs) {
      const text = Object.hasOwn(value, sub.id) ? value[sub.id] : undefined;
      if (text !== undefined) {
        out.push([sub.id, this.#typed(sub, text, { ...at, field: `${def.id}.${sub.id}` })]);
      }
    }
    const known = new Set(subs.map((s) => s.id));
    for (const [key, text] of Object.entries(value)) if (!known.has(key)) out.push([key, text]);
    return { members: out };
  }

  /** `N` and `R` values are JSON numbers, with their text unchanged (REQ-CON-005). */
  #typed(def: { type?: string }, text: string, at: Location): OutValue {
    if (def.type !== 'N' && def.type !== 'R') return text;
    if (JSON_NUMBER.test(text)) return { raw: text };
    this.#log.push({
      code: 'FIELD_INVALID',
      severity: 'error',
      message: `Field ${at.field} of type ${def.type} is not a JSON number; written as a string`,
      ...at,
    });
    return text;
  }
}

function genericField(value: FieldValue): OutValue {
  if (typeof value === 'string' || Array.isArray(value)) return value;
  return { members: Object.entries(value) };
}

/** An unknown node: its fields, then its children by `rec`. */
function genericNode(node: Node): OutValue {
  const out: Members = Object.entries(node.f).map(([key, value]) => [key, genericField(value)]);
  const byRec = new Map<string, OutValue[]>();
  for (const child of node.c ?? []) {
    const list = byRec.get(child.rec) ?? [];
    list.push(genericNode(child));
    byRec.set(child.rec, list);
  }
  for (const [rec, list] of byRec) out.push([rec, list.length > 1 ? list : (list[0] as OutValue)]);
  return { members: out };
}
