import type { Node } from '../tree/types.ts';

interface Trail {
  readonly node: Node;
  readonly step: string;
  readonly up: Trail | null;
}

/**
 * Renders the REQ-GRM-004 node path of `node`, for example `SG25[3]/QTY[1]`: each step is the
 * node's `rec` and its 1-based position among siblings with the same `rec`. Returns `''` for the
 * root and `null` when `node` is not in the tree. Iterative, so deep trees are safe.
 */
export function nodePath(root: Node, node: Node): string | null {
  if (node === root) return '';
  const stack: Trail[] = [{ node: root, step: '', up: null }];
  for (let trail = stack.pop(); trail !== undefined; trail = stack.pop()) {
    const seen = new Map<string, number>();
    for (const child of trail.node.c ?? []) {
      const position = (seen.get(child.rec) ?? 0) + 1;
      seen.set(child.rec, position);
      const next: Trail = { node: child, step: `${child.rec}[${position}]`, up: trail };
      if (child === node) return render(next);
      stack.push(next);
    }
  }
  return null;
}

function render(trail: Trail): string {
  const steps: string[] = [];
  for (let t: Trail | null = trail; t?.up != null; t = t.up) steps.push(t.step);
  return steps.reverse().join('/');
}
