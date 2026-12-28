// Graph to React Flow nodes and edges (WP-710 deliverable 2). Input reads, context values and
// constants sit on the left, functions next, variables, loops and guards after them, and output
// fields on the right; an edge means "feeds". The view is derived and never stored.
import { type Expr, type MappingGraph, READ_METHODS, type Step, WRITE_METHODS } from './model.ts';

export type FlowKind =
  | 'read'
  | 'context'
  | 'constant'
  | 'function'
  | 'variable'
  | 'loop'
  | 'guard'
  | 'action'
  | 'code'
  | 'target';

export interface FlowNode {
  id: string;
  position: { x: number; y: number };
  data: { kind: FlowKind; label: string };
}

export interface FlowEdge {
  id: string;
  source: string;
  target: string;
}

const COLUMN: Record<FlowKind, number> = {
  read: 0,
  context: 0,
  constant: 0,
  function: 1,
  variable: 2,
  loop: 2,
  guard: 2,
  action: 2,
  code: 2,
  target: 3,
};

/** What a variable name stands for: its node, and the tree path it selects, if any. */
interface Binding {
  node: string;
  path: string | null;
  /** The output path for a variable holding an output node. */
  out: string | null;
}

export function graphToFlow(graph: MappingGraph): { nodes: FlowNode[]; edges: FlowEdge[] } {
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const rows = [0, 0, 0, 0];
  const [inn, ctx] = graph.params;

  const node = (kind: FlowKind, label: string): string => {
    const id = `n${nodes.length + 1}`;
    const column = COLUMN[kind];
    const row = rows[column] ?? 0;
    rows[column] = row + 1;
    nodes.push({ id, position: { x: column * 280, y: row * 70 }, data: { kind, label } });
    return id;
  };
  const edge = (source: string, target: string) => {
    edges.push({ id: `e${edges.length + 1}`, source, target });
  };
  const join = (base: string | null, path: string) => (base ? `${base}/${path}` : path);

  /** The input path an expression selects (`SG25/LIN`), or null. */
  const pathOf = (e: Expr, scope: Map<string, Binding>): string | null => {
    if (e.kind === 'ref' && e.path.length === 1) {
      const name = e.path[0] as string;
      return name === inn ? '' : (scope.get(name)?.path ?? null);
    }
    if (e.kind === 'call' && e.target && ['one', 'all'].includes(e.method)) {
      const base = pathOf(e.target, scope);
      const arg = e.args[0];
      if (base !== null && arg?.kind === 'lit') return join(base || null, String(arg.value));
    }
    return null;
  };

  /** The output path an expression writes to (`lines/line`), or null. */
  const outOf = (e: Expr, scope: Map<string, Binding>): string | null => {
    if (e.kind === 'ref' && e.path.length === 1) return scope.get(e.path[0] as string)?.out ?? null;
    if (e.kind === 'call' && e.target && WRITE_METHODS.has(e.method)) {
      const base = outOf(e.target, scope);
      const arg = e.args[0];
      if (base !== null && arg?.kind === 'lit') return join(base || null, String(arg.value));
    }
    if (e.kind === 'call' && e.target?.kind === 'ref' && e.method === 'newDoc') return '';
    return null;
  };

  const value = (e: Expr, scope: Map<string, Binding>): string => {
    switch (e.kind) {
      case 'lit':
        return node('constant', JSON.stringify(e.value));
      case 'ref': {
        const bound = e.path.length === 1 ? scope.get(e.path[0] as string) : undefined;
        return bound ? bound.node : node('context', e.path.join('.'));
      }
      case 'call': {
        const base = e.target && READ_METHODS.has(e.method) ? pathOf(e.target, scope) : null;
        if (base !== null) {
          const [first, second] = e.args.map((a) => (a.kind === 'lit' ? String(a.value) : '…'));
          // get(field) reads the node itself; value/require/decimal(path, field) a field below
          // it; one/all/count(path) select nodes.
          const label =
            e.method === 'get'
              ? `${base} · ${first}`
              : second === undefined
                ? join(base || null, first ?? '…')
                : `${join(base || null, first ?? '…')} · ${second}`;
          return node('read', label);
        }
        const isCtx = e.target?.kind === 'ref' && e.target.path[0] === ctx;
        const label =
          isCtx && e.target?.kind === 'ref'
            ? [...e.target.path.slice(1), e.method].join('.')
            : e.method;
        const id = node('function', label);
        for (const arg of e.args) edge(value(arg, scope), id);
        return id;
      }
      case 'object':
      case 'array':
      case 'template': {
        const id = node('function', e.kind === 'template' ? 'text' : e.kind);
        const parts =
          e.kind === 'object'
            ? e.fields.map((f) => f.value)
            : e.kind === 'array'
              ? e.items
              : e.values;
        for (const part of parts) edge(value(part, scope), id);
        return id;
      }
      case 'not':
      case 'binary': {
        const id = node('function', e.kind === 'not' ? '!' : e.op);
        for (const part of e.kind === 'not' ? [e.operand] : [e.left, e.right]) {
          edge(value(part, scope), id);
        }
        return id;
      }
      case 'code':
        return node('code', e.text);
    }
  };

  /** Output fields of a write: one target node per (dotted) field, fed by its value. */
  const fields = (path: string, obj: Expr, scope: Map<string, Binding>, prefix = '') => {
    if (obj.kind !== 'object') {
      edge(value(obj, scope), node('target', `${path} · ${prefix || '*'}`));
      return;
    }
    for (const f of obj.fields) {
      const name = prefix ? `${prefix}.${f.key}` : f.key;
      if (f.value.kind === 'object') fields(path, f.value, scope, name);
      else edge(value(f.value, scope), node('target', `${path} · ${name}`));
    }
  };

  const walk = (body: Step[], scope: Map<string, Binding>) => {
    for (const s of body) {
      switch (s.kind) {
        case 'bind': {
          const id = node('variable', s.name);
          scope.set(s.name, { node: id, path: pathOf(s.value, scope), out: outOf(s.value, scope) });
          if (s.value.kind === 'call' && WRITE_METHODS.has(s.value.method)) write(s.value, scope);
          else edge(value(s.value, scope), id);
          break;
        }
        case 'loop': {
          const path = pathOf(s.over, scope);
          const id = node('loop', `for each ${path ?? '…'}`);
          const inner = new Map(scope);
          inner.set(s.item, { node: id, path, out: null });
          walk(s.body, inner);
          break;
        }
        case 'guard': {
          const stop =
            s.stop.kind === 'return' && s.stop.value?.kind === 'call' ? s.stop.value : null;
          const label =
            stop?.method === 'fail' && stop.args[0]?.kind === 'lit'
              ? `fail '${stop.args[0].value}'`
              : stop?.method === 'skip'
                ? 'skip'
                : s.stop.kind === 'continue'
                  ? 'skip item'
                  : 'stop';
          edge(value(s.when, scope), node('guard', label));
          break;
        }
        case 'effect':
          if (s.expr.kind === 'call' && WRITE_METHODS.has(s.expr.method)) write(s.expr, scope);
          else value(s.expr, scope);
          break;
        case 'return':
          if (s.value) edge(value(s.value, scope), node('action', 'return'));
          break;
        case 'continue':
          node('action', 'continue');
          break;
        case 'code':
          node('code', s.text);
          break;
      }
    }
  };

  const write = (call: Expr & { kind: 'call' }, scope: Map<string, Binding>) => {
    const path = outOf(call, scope) ?? '?';
    const obj = call.args[1];
    if (obj) fields(path, obj, scope);
  };

  walk(graph.body, new Map());
  return { nodes, edges };
}
