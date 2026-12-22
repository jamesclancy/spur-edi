// The typegen model (WP-206): paths, field addresses and their documentation, read from one
// resolved grammar. Pure; no I/O (REQ-CON-002).
import { DOC_KEYS, type DocKey, type LayerId, type ResolvedGrammar } from '../resolve.ts';
import type { Documentation, Field, StructureNode, Usage } from '../types.ts';

/** One code of a code list with its meaning (REQ-GRM-016). */
export interface CodeDoc {
  readonly code: string;
  readonly meaning: string;
}

/**
 * Looks up the codes of a code list by id (a field's `codes`), or `undefined` when unknown.
 * Grammars name code lists but do not hold them, so callers supply them.
 */
export type CodeListSource = (id: string) => readonly CodeDoc[] | undefined;

/** Documentation of one path or field, as data for editor hover and completion (Q-230). */
export interface NodeDoc {
  readonly title?: string;
  readonly usage?: Usage;
  readonly description?: string;
  readonly example?: string;
  readonly notes?: string;
  readonly seeAlso?: readonly string[];
  /** The deprecation reason. */
  readonly deprecated?: string;
  /** The field's code list id, when it has one. */
  readonly codeList?: string;
  /** Code meanings of the field's code list; empty for paths or when no list is supplied. */
  readonly codes: readonly CodeDoc[];
  /** The top-most layer any documentation property came from (REQ-GRM-017). */
  readonly layer: LayerId;
  /** The layer of each documentation property present. */
  readonly layers: Readonly<Partial<Record<DocKey, LayerId>>>;
}

export interface PathDoc extends NodeDoc {
  /** The path without filters or indexes, as given (absolute or relative). */
  readonly path: string;
  readonly kind: 'record' | 'group';
  /** The record id; for a group, the id of the record that identifies it. */
  readonly record: string;
}

export interface FieldDoc extends NodeDoc {
  /** The field address without repetition indexes, for example `C516.5025`. */
  readonly field: string;
  readonly record: string;
  /** True when the field (or its composite) repeats, so `C516[1].5025` is valid. */
  readonly repeated: boolean;
}

/** One structure node with its absolute path. */
export interface PathNode {
  readonly name: string;
  readonly kind: 'record' | 'group';
  readonly steps: readonly string[];
  /** Provenance key of the structure node, `structure:SG2/NAD` (resolve.ts). */
  readonly provKey: string;
  readonly record: string;
  readonly node: StructureNode;
  readonly children: PathNode[];
}

export interface FieldEntry {
  readonly address: string;
  readonly record: string;
  /** The repeating field id (`C516`), when the field or its composite repeats. */
  readonly repeatId: string | undefined;
  readonly def: Documentation & { codes?: string };
  readonly provKey: string;
}

export interface Model {
  readonly resolved: ResolvedGrammar;
  /** Top-level structure nodes. */
  readonly roots: PathNode[];
  /** Every structure node, pre-order (document order). */
  readonly nodes: PathNode[];
  /** Records used in the structure, in order of first appearance. */
  readonly records: string[];
  /** Field entries in record order, then field order. */
  readonly fields: FieldEntry[];
}

const nameOf = (node: StructureNode): string => node.group ?? (node.record as string);

function firstRecord(node: StructureNode): string {
  if (node.record !== undefined) return node.record;
  return firstRecord(node.children[0] as StructureNode);
}

function buildNodes(
  nodes: readonly StructureNode[],
  steps: readonly string[],
  provAt: string,
  out: PathNode[],
): PathNode[] {
  const seen = new Map<string, number>();
  return nodes.map((node) => {
    const name = nameOf(node);
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    const provKey = `${provAt}${provAt.endsWith(':') ? '' : '/'}${name}${n > 1 ? `[${n}]` : ''}`;
    const path: PathNode = {
      name,
      kind: node.group === undefined ? 'record' : 'group',
      steps: [...steps, name],
      provKey,
      record: firstRecord(node),
      node,
      children: [],
    };
    out.push(path);
    if (node.children !== undefined) {
      path.children.push(...buildNodes(node.children, path.steps, provKey, out));
    }
    return path;
  });
}

function fieldEntries(record: string, fields: readonly Field[]): FieldEntry[] {
  const out: FieldEntry[] = [];
  for (const field of fields) {
    const repeatId = (field.repeat ?? 1) > 1 ? field.id : undefined;
    if (field.composite === undefined) {
      const provKey = `field:${record}/${field.id}`;
      out.push({ address: field.id, record, repeatId, def: field, provKey });
      continue;
    }
    for (const sub of field.composite) {
      const address = `${field.id}.${sub.id}`;
      out.push({ address, record, repeatId, def: sub, provKey: `field:${record}/${address}` });
    }
  }
  return out;
}

const cache = new WeakMap<ResolvedGrammar, Model>();

/** Builds (and caches per resolved grammar) the typegen model. */
export function modelOf(resolved: ResolvedGrammar): Model {
  const hit = cache.get(resolved);
  if (hit !== undefined) return hit;
  const nodes: PathNode[] = [];
  const roots = buildNodes(resolved.grammar.structure ?? [], [], 'structure:', nodes);
  const records: string[] = [];
  for (const node of nodes) {
    if (node.kind === 'record' && !records.includes(node.record)) records.push(node.record);
  }
  const defs = resolved.grammar.records ?? {};
  const fields = records.flatMap((id) => fieldEntries(id, defs[id]?.fields ?? []));
  const model: Model = { resolved, roots, nodes, records, fields };
  cache.set(resolved, model);
  return model;
}

/** Splits a path into steps at `/` outside brackets, and drops each step's filters and index. */
export function pathSteps(path: string): string[] {
  const steps: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of path) {
    if (ch === '[') depth += 1;
    else if (ch === ']') depth = Math.max(0, depth - 1);
    if (ch === '/' && depth === 0) {
      steps.push(current);
      current = '';
    } else current += ch;
  }
  steps.push(current);
  return steps.map((s) => {
    const at = s.indexOf('[');
    return at < 0 ? s : s.slice(0, at);
  });
}

/** `C516[1].5025` to `C516.5025`; `1004[2]` to `1004`. */
export const plainField = (field: string): string => field.replace(/\[[^\]]*\]/g, '');

const sameSteps = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((s, i) => s === b[i]);

/**
 * The nodes a path selects: the absolute match when there is one, else every node whose path
 * ends with the steps (a relative path from a group or record instance).
 */
export function nodesAt(model: Model, steps: readonly string[]): PathNode[] {
  const absolute = model.nodes.filter((n) => sameSteps(n.steps, steps));
  if (absolute.length > 0) return absolute;
  return model.nodes.filter(
    (n) => n.steps.length > steps.length && sameSteps(n.steps.slice(-steps.length), steps),
  );
}

interface DocSource {
  readonly def: Documentation;
  readonly provKey: string;
}

/** Merges documentation from sources, earlier sources winning, with each property's layer. */
export function docOf(
  model: Model,
  sources: readonly DocSource[],
  codes: { list?: string; source?: CodeListSource } = {},
): NodeDoc {
  const { layers: order, provenance } = model.resolved;
  const base = order[0] as LayerId;
  const values: Record<string, unknown> = {};
  const layers: Partial<Record<DocKey, LayerId>> = {};
  for (const key of DOC_KEYS) {
    const from = sources.find((s) => s.def[key] !== undefined);
    if (from === undefined) continue;
    values[key] = from.def[key];
    layers[key] = provenance.get(from.provKey)?.[key] ?? base;
  }
  const top = Object.values(layers).reduce(
    (best, layer) => (order.indexOf(layer) > order.indexOf(best) ? layer : best),
    base,
  );
  const deprecated = values.deprecated as { reason: string } | undefined;
  const list = codes.list;
  return {
    ...(values.title === undefined ? {} : { title: values.title as string }),
    ...(values.usage === undefined ? {} : { usage: values.usage as Usage }),
    ...(values.description === undefined ? {} : { description: values.description as string }),
    ...(values.example === undefined ? {} : { example: values.example as string }),
    ...(values.notes === undefined ? {} : { notes: values.notes as string }),
    ...(values.seeAlso === undefined ? {} : { seeAlso: values.seeAlso as string[] }),
    ...(deprecated === undefined ? {} : { deprecated: deprecated.reason }),
    ...(list === undefined ? {} : { codeList: list }),
    codes: list === undefined ? [] : [...(codes.source?.(list) ?? [])],
    layer: top,
    layers,
  };
}

/** Documentation of a structure node: its own properties, then (records) the record's. */
export function nodeDoc(model: Model, node: PathNode, path: string): PathDoc {
  const sources: DocSource[] = [{ def: node.node, provKey: node.provKey }];
  const record = model.resolved.grammar.records?.[node.record];
  if (node.kind === 'record' && record !== undefined) {
    sources.push({ def: record, provKey: `record:${node.record}` });
  }
  return { ...docOf(model, sources), path, kind: node.kind, record: node.record };
}

/** Documentation of a field entry. */
export function fieldDoc(model: Model, entry: FieldEntry, codes?: CodeListSource): FieldDoc {
  const doc = docOf(model, [{ def: entry.def, provKey: entry.provKey }], {
    ...(entry.def.codes === undefined ? {} : { list: entry.def.codes }),
    ...(codes === undefined ? {} : { source: codes }),
  });
  return {
    ...doc,
    field: entry.address,
    record: entry.record,
    repeated: entry.repeatId !== undefined,
  };
}
