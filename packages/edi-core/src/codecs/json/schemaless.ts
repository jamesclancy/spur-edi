// Schemaless JSON (Q-029 item 6, SPEC-Q-122): with no grammar, the JSON shape alone builds the
// tree. An object is a node; scalar members are fields keyed by member name; object members are
// child nodes with `rec` = member name; arrays are repeated child nodes named after the member;
// a top-level array is repeated children of the root.
//
// SPEC-Q-122: tree values are strings (section 9), so JSON types the tree cannot otherwise hold
// are recorded in a reserved field `#types` (a composite: member name to kind), which lets the
// writer give back a deep-equal document:
// - `number`, `boolean`, `null`: the scalar field's JSON type (strings need no entry);
// - `array`: the member was an array of objects or arrays (its elements are child nodes);
// - `[...]`: a scalar array with non-string elements, one letter per element
//   (`s` string, `n` number, `b` boolean, `z` null). Scalar arrays are string-list fields.
// An array element that is not an object becomes a wrapper node holding it as member `#item`; a
// document whose root is not an object is the root as such a wrapper. Member names starting with
// `#`, and `__proto__` (SPEC-Q-079), are stored with one more leading `#`. Path syntax cannot name
// `#` names, so mappings never meet them by accident. Output lists scalar members before object
// and array members, each in input order.
//
// SPEC-Q-122 (decided): a schemaless tree holds at most `MAX_TREE_NODES` nodes, and the reader
// bounds its depth by `MAX_TREE_DEPTH`, so the codec rejects input the tree contract would.
import type { Issue } from '../../issues/index.ts';
import { MAX_TREE_NODES } from '../../tree/schema.ts';
import type { FieldValue, Node } from '../../tree/types.ts';
import { IssueLog } from '../issue-log.ts';
import { setField } from './grammar-mode.ts';
import { JSON_NUMBER, type JsonObject, type JsonValue, readJson } from './reader.ts';
import { encodeJson, type JsonWriteOptions, type OutValue } from './writer.ts';

/** Reserved field of a schemaless node: JSON kinds by member name. */
export const JSON_TYPES_FIELD = '#types';
/** Reserved member name of a wrapper node: the wrapped array element or root value. */
export const JSON_ITEM = '#item';
/** `rec` of a schemaless root by default (SPEC-Q-122). */
export const SCHEMALESS_ROOT = 'json';

export interface SchemalessParseOptions {
  /** `rec` of the root node; defaults to `json`. */
  readonly root?: string;
}

export interface SchemalessParseResult {
  readonly tree: Node;
  readonly issues: Issue[];
}

const LETTER = { string: 's', number: 'n', boolean: 'b', null: 'z' } as const;
type ScalarKind = keyof typeof LETTER;

const escapeName = (name: string): string =>
  name.startsWith('#') || name === '__proto__' ? `#${name}` : name;

const unescapeName = (name: string): string => (name.startsWith('#') ? name.slice(1) : name);

function scalar(value: JsonValue): { text: string; kind: ScalarKind } | undefined {
  switch (value.kind) {
    case 'string':
      return { text: value.value, kind: 'string' };
    case 'number':
      return { text: value.text, kind: 'number' };
    case 'literal':
      if (value.text === 'null') return { text: '', kind: 'null' };
      return { text: value.text, kind: 'boolean' };
    default:
      return undefined;
  }
}

/** Thrown when a tree would hold more than `MAX_TREE_NODES` nodes. */
class NodeLimit extends Error {
  readonly at: JsonValue;
  constructor(at: JsonValue) {
    super('too many nodes');
    this.at = at;
  }
}

/** Counts the nodes of one tree under construction. */
class NodeBudget {
  #nodes = 0;

  /** Takes one node for `at`; throws `NodeLimit` past the cap. */
  take(at: JsonValue): void {
    this.#nodes += 1;
    if (this.#nodes > MAX_TREE_NODES) throw new NodeLimit(at);
  }
}

class NodeBuilder {
  readonly node: Node & { c: Node[] };
  readonly #types: Record<string, string> = {};
  readonly #budget: NodeBudget;

  constructor(rec: string, at: JsonValue, budget: NodeBudget) {
    budget.take(at);
    this.#budget = budget;
    this.node = { rec, f: {}, c: [] };
  }

  member(name: string, value: JsonValue): void {
    const simple = scalar(value);
    if (simple !== undefined) {
      setField(this.node.f, name, simple.text);
      if (simple.kind !== 'string') setField(this.#types, name, simple.kind);
      return;
    }
    if (value.kind === 'object') {
      this.node.c.push(objectNode(name, value, this.#budget));
      return;
    }
    if (value.kind !== 'array') return;
    const items = value.items.map(scalar);
    if (items.every((item) => item !== undefined)) {
      setField(
        this.node.f,
        name,
        items.map((item) => item.text),
      );
      if (items.some((item) => item.kind !== 'string')) {
        setField(this.#types, name, `[${items.map((item) => LETTER[item.kind]).join('')}]`);
      }
      return;
    }
    setField(this.#types, name, 'array');
    for (const item of value.items) {
      this.node.c.push(
        item.kind === 'object'
          ? objectNode(name, item, this.#budget)
          : wrapperNode(name, item, this.#budget),
      );
    }
  }

  finish(): Node {
    if (Object.keys(this.#types).length > 0) setField(this.node.f, JSON_TYPES_FIELD, this.#types);
    if (this.node.c.length === 0) return { rec: this.node.rec, f: this.node.f };
    return this.node;
  }
}

function objectNode(rec: string, value: JsonObject, budget: NodeBudget): Node {
  const builder = new NodeBuilder(rec, value, budget);
  for (const [name, member] of value.members) builder.member(escapeName(name), member);
  return builder.finish();
}

function wrapperNode(rec: string, value: JsonValue, budget: NodeBudget): Node {
  const builder = new NodeBuilder(rec, value, budget);
  builder.member(JSON_ITEM, value);
  return builder.finish();
}

/**
 * Parses JSON without a grammar into a Q-029 tree. Invalid JSON, and JSON whose tree would hold
 * more than `MAX_TREE_NODES` nodes, gives an empty root and an issue with line and byte offset.
 */
export function parseJsonSchemaless(
  input: Uint8Array,
  options: SchemalessParseOptions = {},
): SchemalessParseResult {
  const root = options.root ?? SCHEMALESS_ROOT;
  const log = new IssueLog();
  const read = readJson(input, log);
  if (read.value === undefined) return { tree: { rec: root, f: {} }, issues: log.issues };
  const budget = new NodeBudget();
  try {
    const tree =
      read.value.kind === 'object'
        ? objectNode(root, read.value, budget)
        : wrapperNode(root, read.value, budget);
    return { tree, issues: log.issues };
  } catch (error) {
    if (!(error instanceof NodeLimit)) throw error;
    log.keep({
      code: 'PARSE_STRUCTURE',
      severity: 'error',
      message: `JSON at line ${error.at.line}, byte ${error.at.offset} makes the tree hold more than ${MAX_TREE_NODES} nodes`,
      segment: error.at.line,
      offset: error.at.offset,
    });
    return { tree: { rec: root, f: {} }, issues: log.issues };
  }
}

/** A string typed by its `#types` kind; text that does not fit the kind stays a string. */
function typedScalar(text: string, kind: string | undefined): OutValue {
  if (kind === 'number' || kind === 'n') return JSON_NUMBER.test(text) ? { raw: text } : text;
  if (kind === 'boolean' || kind === 'b') {
    return text === 'true' || text === 'false' ? { raw: text } : text;
  }
  if (kind === 'null' || kind === 'z') return { raw: 'null' };
  return text;
}

function fieldValue(value: FieldValue, kind: string | undefined): OutValue {
  if (typeof value === 'string') return typedScalar(value, kind);
  if (Array.isArray(value)) {
    const letters = kind?.startsWith('[') === true ? kind.slice(1, -1) : '';
    return value.map((item, i) => typedScalar(item, letters[i]));
  }
  return { members: Object.entries(value) };
}

function typesOf(node: Node): Readonly<Record<string, string>> {
  const types = Object.hasOwn(node.f, JSON_TYPES_FIELD) ? node.f[JSON_TYPES_FIELD] : undefined;
  return types !== undefined && typeof types === 'object' && !Array.isArray(types) ? types : {};
}

/** The JSON value of member `name` of `node`: its field, or its children named `name`. */
function memberValue(node: Node, name: string, types: Readonly<Record<string, string>>) {
  const kind = Object.hasOwn(types, name) ? types[name] : undefined;
  if (Object.hasOwn(node.f, name)) return fieldValue(node.f[name] as FieldValue, kind);
  const values = (node.c ?? []).filter((child) => child.rec === name).map(nodeValue);
  return kind === 'array' || values.length !== 1 ? values : (values[0] as OutValue);
}

function isWrapper(node: Node): boolean {
  return (
    Object.hasOwn(node.f, JSON_ITEM) || (node.c ?? []).some((child) => child.rec === JSON_ITEM)
  );
}

function nodeValue(node: Node): OutValue {
  const types = typesOf(node);
  if (isWrapper(node)) return memberValue(node, JSON_ITEM, types);
  const members: Array<[string, OutValue]> = [];
  for (const name of Object.keys(node.f)) {
    if (name !== JSON_TYPES_FIELD)
      members.push([unescapeName(name), memberValue(node, name, types)]);
  }
  const done = new Set(Object.keys(node.f));
  for (const child of node.c ?? []) {
    if (done.has(child.rec)) continue;
    done.add(child.rec);
    members.push([unescapeName(child.rec), memberValue(node, child.rec, types)]);
  }
  return { members };
}

/** Writes a schemaless tree back as JSON (compact unless `pretty`). */
export function writeJsonSchemaless(
  tree: Node,
  options: JsonWriteOptions = {},
): { bytes: Uint8Array; issues: readonly Issue[] } {
  return { bytes: encodeJson(nodeValue(tree), options), issues: [] };
}
