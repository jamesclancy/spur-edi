import type { FieldValue, Node } from './types.ts';

/** Deep copy of a field value. */
export function cloneFieldValue(value: FieldValue): FieldValue {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return [...value];
  return { ...value };
}

/** Deep copy of a tree. Iterative, so very deep trees do not exhaust the stack. */
export function cloneTree(root: Node): Node {
  const copy = cloneShallow(root);
  const stack: Array<[Node, Node]> = [[root, copy]];
  for (let pair = stack.pop(); pair !== undefined; pair = stack.pop()) {
    const [from, to] = pair;
    if (from.c === undefined) continue;
    to.c = from.c.map((child) => {
      const childCopy = cloneShallow(child);
      stack.push([child, childCopy]);
      return childCopy;
    });
  }
  return copy;
}

function cloneShallow(node: Node): Node {
  const f: Record<string, FieldValue> = {};
  for (const [key, value] of Object.entries(node.f)) f[key] = cloneFieldValue(value);
  return { rec: node.rec, f };
}
