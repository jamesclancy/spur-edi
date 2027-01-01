import {
  type Expr,
  type KeyedNode,
  listSteps,
  type MappingGraph,
  type NodeIdentity,
  nodeKeys,
  READ_METHODS,
  type Step,
  subExprs,
  WRITE_METHODS,
} from '../src/index.ts';

// WP-924 AC5, tests only: a model of the canvas's nodes (apps/web canvas.ts makes the real ones)
// with the identities WP-924 deliverable 2 names: a read or target address, a variable or loop
// item name, a function's call (its kind and settings), a code or guard statement, and for a
// value's nodes the variable, target or action they feed. It never uses step indexes or source
// offsets, as the canvas must not.

/** One modelled node: the step it belongs to (by the step object) and its identity. */
export interface ModelNode extends KeyedNode {
  step: Step;
}

const text = (e: Expr | undefined): string | undefined =>
  e?.kind === 'lit' && typeof e.value === 'string' ? e.value : undefined;

/** The nodes of a value that feeds the node `within` (a variable, target or action). */
function valueNodes(e: Expr, step: Step, out: ModelNode[], within: NodeIdentity): void {
  if (e.kind === 'code') {
    out.push({ kind: 'code', identity: { expr: e }, within, step });
    return;
  }
  if (e.kind === 'call' && e.target && READ_METHODS.has(e.method)) {
    const [path, field] = e.args.map(text);
    if (path !== undefined) {
      const address = field === undefined ? { path } : { path, field };
      out.push({ kind: 'read', identity: { address }, within, step });
      return;
    }
  }
  if (e.kind === 'call') out.push({ kind: 'function', identity: { expr: e }, within, step });
  for (const x of subExprs(e)) valueNodes(x, step, out, within);
}

function stepNodes(s: Step, out: ModelNode[]): void {
  switch (s.kind) {
    case 'bind':
      out.push({ kind: 'variable', identity: { name: s.name }, step: s });
      valueNodes(s.value, s, out, { name: s.name });
      return;
    case 'loop':
      out.push({ kind: 'loop', identity: { name: s.item }, step: s });
      return;
    case 'guard':
      out.push({ kind: 'guard', identity: { step: s }, step: s });
      return;
    case 'effect': {
      const e = s.expr;
      const path = e.kind === 'call' ? text(e.args[0]) : undefined;
      const fields = e.kind === 'call' ? e.args[1] : undefined;
      if (e.kind === 'call' && WRITE_METHODS.has(e.method) && path && fields?.kind === 'object') {
        for (const f of fields.fields) {
          const address = { path, field: f.key };
          out.push({ kind: 'target', identity: { address }, step: s });
          valueNodes(f.value, s, out, { address });
        }
        return;
      }
      out.push({ kind: 'action', identity: { expr: e }, step: s });
      for (const x of subExprs(e)) valueNodes(x, s, out, { expr: e });
      return;
    }
    case 'return':
    case 'continue':
      out.push({ kind: 'return', identity: { step: s }, step: s });
      return;
    case 'code':
      out.push({ kind: 'code', identity: { step: s }, step: s });
      return;
  }
}

/** The modelled nodes of a graph in step order, each with its key. */
export function keyedNodes(graph: MappingGraph): Array<ModelNode & { key: string }> {
  const nodes: ModelNode[] = [];
  for (const { step } of listSteps(graph)) stepNodes(step, nodes);
  const keys = nodeKeys(nodes);
  return nodes.map((n, i) => ({ ...n, key: keys[i] as string }));
}
