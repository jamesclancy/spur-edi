// Grammar trees as handles for the visual mapper (WP-832, REQ-WEB-015, spike section 3): the input
// and output grammars as lazily expanded tree nodes built from WP-206's `listCompletions` and
// `fieldDocs` (the lookups the Monaco hover uses, REQ-GRM-018), the read and target references of
// a mapping graph (WP-830) resolved to those nodes, required output markers and unknown paths.
// Pure data; the panes (components/mappings/grammar-pane.tsx) only render it.
import { type FieldDoc, listCompletions, type NodeDoc, type PathDoc } from '@spur/grammar/typegen';
import type { Expr, MappingGraph, Step } from '@spur/mapping-graph';
import { READ_METHODS, WRITE_METHODS } from '@spur/mapping-graph';
import type { SideGrammar, StudioGrammars } from './docs';
import { recordFields } from './docs';
import { splitSteps } from './filters';
import type { Side } from './literals';
import type { TreeHint } from './tree';

/** The drag data type of a field or node handle; the canvas (WP-833) reads it on drop. */
export const HANDLE_MIME = 'application/x-spur-grammar-handle';

export interface HandleNode {
  /** `SG25/LIN` for a group or record, `SG25/LIN#C212.7140` for a field. */
  key: string;
  side: Side;
  kind: 'group' | 'record' | 'field';
  /** The step name or field address shown first in the item. */
  label: string;
  /** The absolute path of the node, or of the field's record. */
  path: string;
  field?: string;
  title?: string;
  usage?: NodeDoc['usage'];
  /** `usage: required` (section 14 test bench warning, AC2). */
  required: boolean;
  hasChildren: boolean;
  /** The parent node's key; null at the top level. */
  parent: string | null;
  hint: TreeHint;
}

/** What a handle carries when dragged. */
export interface HandleData {
  side: Side;
  path: string;
  field?: string;
}

const handleOf = (
  base: Pick<HandleNode, 'key' | 'side' | 'kind' | 'label' | 'path' | 'parent' | 'hasChildren'>,
  doc: PathDoc | FieldDoc,
  heading: string,
  field?: string,
): HandleNode => ({
  ...base,
  ...(field === undefined ? {} : { field }),
  ...(doc.title ? { title: doc.title } : {}),
  ...(doc.usage ? { usage: doc.usage } : {}),
  required: doc.usage === 'required',
  hint: { heading, doc },
});

const structureChildren = (g: SideGrammar, path: string) =>
  listCompletions(g.resolved, path === '' ? '' : `${path}/`);

const recordHasFields = (g: SideGrammar, record: string) =>
  (g.resolved.grammar.records?.[record]?.fields?.length ?? 0) > 0;

/**
 * The children of `parent` (the top level when null), computed on demand so a large grammar
 * builds only what is expanded: a record's fields first, then its structure children.
 */
export function handleChildren(
  g: SideGrammar,
  side: Side,
  parent: HandleNode | null,
): HandleNode[] {
  if (parent?.kind === 'field') return [];
  const path = parent?.path ?? '';
  const fields =
    parent?.kind === 'record'
      ? recordFields(g, path).map((f) => {
          const base = { key: `${path}#${f.field}`, label: f.field, path, hasChildren: false };
          return handleOf(
            { ...base, side, kind: 'field', parent: parent.key },
            f,
            `${f.record} ${f.field}`,
            f.field,
          );
        })
      : [];
  const nodes = structureChildren(g, path).map((c) => {
    const hasChildren =
      c.kind === 'group' ||
      recordHasFields(g, c.doc.record) ||
      structureChildren(g, c.path).length > 0;
    const base = { key: c.path, label: c.step, path: c.path, hasChildren };
    return handleOf({ ...base, side, kind: c.kind, parent: parent?.key ?? null }, c.doc, c.path);
  });
  return [...fields, ...nodes];
}

interface Index {
  nodes: HandleNode[];
  byKey: Map<string, HandleNode>;
}
const indexCache = new WeakMap<SideGrammar, Partial<Record<Side, Index>>>();

function indexOf(g: SideGrammar, side: Side): Index {
  const sides = indexCache.get(g) ?? {};
  indexCache.set(g, sides);
  const hit = sides[side];
  if (hit) return hit;
  const nodes: HandleNode[] = [];
  const walk = (parent: HandleNode | null) => {
    for (const n of handleChildren(g, side, parent)) {
      nodes.push(n);
      if (n.hasChildren) walk(n);
    }
  };
  walk(null);
  const entry = { nodes, byKey: new Map(nodes.map((n) => [n.key, n])) };
  sides[side] = entry;
  return entry;
}

/** Every node of the grammar, depth first (search and reference resolution). Cached. */
export const allHandles = (g: SideGrammar, side: Side): readonly HandleNode[] =>
  indexOf(g, side).nodes;

/** The node with `key`, or undefined. */
export const handleByKey = (g: SideGrammar, side: Side, key: string): HandleNode | undefined =>
  indexOf(g, side).byKey.get(key);

/** One path or field a mapping graph reads (input side) or writes (output side). */
export interface GraphRef {
  side: Side;
  role: 'read' | 'target';
  kind: 'path' | 'field';
  /** The path as written; for a field, the path of the record its receiver selects. */
  text: string;
  field?: string;
  /** The node's steps combined with its receiver's, without filters or indexes. */
  steps: string[];
  /** The 1-based number of the step it appears in, counting nested steps in order. */
  step: number;
}

/** Steps of a path with filters and indexes dropped. */
export const plainSteps = (path: string): string[] =>
  splitSteps(path).map((s) => {
    const at = s.indexOf('[');
    return at < 0 ? s : s.slice(0, at);
  });

interface Scope {
  side: Side;
  doc: boolean;
  /** The written path of the node's selection (Monaco's record path for fields). */
  text: string;
  steps: string[];
}

const DOC_PATH = new Set([...READ_METHODS, ...WRITE_METHODS, 'remove']);
const NODE_PATH = new Set(['one', 'all', 'add']);
const FIELD_SECOND = new Set(['value', 'require', 'decimal']);
const RETURNS_NODE = new Set(['one', 'all', 'add', 'set']);

const subExprs = (e: Expr): Expr[] => {
  if (e.kind === 'object') return e.fields.map((f) => f.value);
  if (e.kind === 'array') return e.items;
  if (e.kind === 'not') return [e.operand];
  if (e.kind === 'template') return e.values;
  if (e.kind === 'binary') return [e.left, e.right];
  return [];
};

const literal = (e: Expr | undefined): string | undefined =>
  e?.kind === 'lit' && typeof e.value === 'string' ? e.value : undefined;

/**
 * The read and target references of a mapping graph, in step order: the input document is
 * `map`'s first parameter, the output any `ctx.newDoc()`; bindings and loop items carry the
 * node they select, so `lin.get('1082')` is field 1082 of `SG25/LIN`.
 */
export function graphRefs(graph: MappingGraph): GraphRef[] {
  const out: GraphRef[] = [];
  const [inn, ctx] = graph.params;
  let step = 0;

  const push = (
    scope: Scope,
    kind: GraphRef['kind'],
    text: string,
    steps: string[],
    field?: string,
  ) =>
    out.push({
      side: scope.side,
      role: scope.side === 'from' ? 'read' : 'target',
      kind,
      text,
      ...(field === undefined ? {} : { field }),
      steps,
      step,
    });

  /** The fields of a write's object argument; a nested object is a composite (`buyer.id`). */
  const fieldsOf = (node: Scope, e: Expr, env: Map<string, Scope>, prefix = '') => {
    if (e.kind !== 'object') return void expr(e, env);
    for (const f of e.fields) {
      if (f.value.kind === 'object' && prefix === '') fieldsOf(node, f.value, env, `${f.key}.`);
      else {
        push(node, 'field', node.text, node.steps, `${prefix}${f.key}`);
        expr(f.value, env);
      }
    }
  };

  const expr = (e: Expr, env: Map<string, Scope>): Scope | null => {
    if (e.kind === 'ref')
      return e.path.length === 1 ? (env.get(e.path[0] as string) ?? null) : null;
    if (e.kind === 'call') return call(e, env);
    for (const sub of subExprs(e)) expr(sub, env);
    return null;
  };

  const call = (e: Extract<Expr, { kind: 'call' }>, env: Map<string, Scope>): Scope | null => {
    const isCtx =
      e.target?.kind === 'ref' && e.target.path.length === 1 && e.target.path[0] === ctx;
    if (isCtx && e.method === 'newDoc') return { side: 'to', doc: true, text: '', steps: [] };
    const receiver = e.target ? expr(e.target, env) : null;
    const [first, second, ...rest] = e.args;
    const path = literal(first);
    if (!receiver) {
      for (const a of e.args) expr(a, env);
      return null;
    }
    if (!receiver.doc && (e.method === 'get' || e.method === 'set')) {
      const field = literal(first);
      if (field !== undefined) push(receiver, 'field', receiver.text, receiver.steps, field);
      for (const a of e.args.slice(field === undefined ? 0 : 1)) expr(a, env);
      return e.method === 'set' ? receiver : null;
    }
    const methods = receiver.doc ? DOC_PATH : NODE_PATH;
    if (!methods.has(e.method) || path === undefined) {
      for (const a of e.args) expr(a, env);
      return null;
    }
    const steps = [...(receiver.doc ? [] : receiver.steps), ...plainSteps(path)];
    push(receiver, 'path', path, steps);
    const selected: Scope = { side: receiver.side, doc: false, text: path, steps };
    if (receiver.doc && FIELD_SECOND.has(e.method) && literal(second) !== undefined) {
      push(receiver, 'field', path, steps, literal(second));
    } else if ((e.method === 'add' || e.method === 'set') && second) {
      fieldsOf(selected, second, env);
    } else if (second) expr(second, env);
    for (const a of rest) expr(a, env);
    return RETURNS_NODE.has(e.method) ? selected : null;
  };

  const steps = (list: readonly Step[], env: Map<string, Scope>) => {
    for (const s of list) {
      step += 1;
      switch (s.kind) {
        case 'bind': {
          const scope = expr(s.value, env);
          if (scope) env.set(s.name, scope);
          else env.delete(s.name);
          break;
        }
        case 'loop': {
          const scope = expr(s.over, env);
          const inner = new Map(env);
          if (scope) inner.set(s.item, scope);
          else inner.delete(s.item);
          steps(s.body, inner);
          break;
        }
        case 'guard':
          expr(s.when, env);
          step -= 1;
          steps([s.stop], env);
          break;
        case 'effect':
          expr(s.expr, env);
          break;
        case 'return':
          if (s.value) expr(s.value, env);
          break;
        default:
          break;
      }
    }
  };

  steps(graph.body, new Map([[inn, { side: 'from', doc: true, text: '', steps: [] }]]));
  return out;
}

const commonPrefix = (a: readonly string[], b: readonly string[]) => {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n += 1;
  return n;
};

/** The structure node a reference's path selects: absolute first, else by its last steps. */
function resolvePath(g: SideGrammar, side: Side, text: string, steps: string[]): HandleNode | null {
  const { byKey, nodes } = indexOf(g, side);
  const combined = byKey.get(steps.join('/'));
  if (combined && combined.kind !== 'field') return combined;
  const own = plainSteps(text);
  const absolute = byKey.get(own.join('/'));
  if (absolute && absolute.kind !== 'field') return absolute;
  let best: HandleNode | null = null;
  let bestScore = -1;
  for (const n of nodes) {
    if (n.kind === 'field') continue;
    const parts = n.path.split('/');
    if (parts.length <= own.length) continue;
    if (parts.slice(-own.length).join('/') !== own.join('/')) continue;
    const score = commonPrefix(parts, steps);
    if (score > bestScore) {
      best = n;
      bestScore = score;
    }
  }
  return best;
}

/** The tree node a reference resolves to, or null when the grammar does not know it. */
export function resolveRef(g: SideGrammar, ref: GraphRef): HandleNode | null {
  let node = resolvePath(g, ref.side, ref.text, ref.steps);
  if (!node || ref.field === undefined) return node;
  // A group's fields are its first record's (WP-206 `fieldDocs`).
  while (node && node.kind === 'group') {
    node = handleChildren(g, ref.side, node).find((c) => c.kind !== 'field') ?? null;
  }
  if (!node) return null;
  const field = ref.field.replace(/\[[^\]]*\]/g, '');
  return handleByKey(g, ref.side, `${node.path}#${field}`) ?? null;
}

/** References whose path or field their side's grammar does not know (deliverable 3). */
export function unknownRefs(grammars: StudioGrammars, refs: readonly GraphRef[]): GraphRef[] {
  return refs.filter((r) => {
    const g = grammars[r.side];
    return g !== undefined && resolveRef(g, r) === null;
  });
}

/**
 * Required output nodes and fields (`usage: required`) by key: `set` when a target reference
 * writes them, or a field or node below them, else `missing` (AC2).
 */
export function requiredMarkers(
  g: SideGrammar,
  refs: readonly GraphRef[],
): Map<string, 'set' | 'missing'> {
  const written = new Set<string>();
  for (const ref of refs) {
    if (ref.side !== 'to') continue;
    for (
      let n = resolveRef(g, ref);
      n;
      n = n.parent ? (handleByKey(g, 'to', n.parent) ?? null) : null
    ) {
      written.add(n.key);
    }
  }
  const out = new Map<string, 'set' | 'missing'>();
  for (const n of allHandles(g, 'to')) {
    if (n.required) out.set(n.key, written.has(n.key) ? 'set' : 'missing');
  }
  return out;
}
