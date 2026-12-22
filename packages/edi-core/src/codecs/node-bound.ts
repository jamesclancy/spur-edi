// The conservative tree node bound of a streaming codec (REQ-GRM-004, Q-183, Q-122): each record
// token counts the most nodes it can add to the tree the structure engine builds, so the codec
// stops a little before the tree would pass `MAX_TREE_NODES`, never after.
import type { StructureNode } from '@spur/grammar';
import { MAX_TREE_NODES } from '../tree/schema.ts';

/**
 * Most nodes each record adds to the tree: one for itself and one for every group nested in the
 * structure that it opens as the group's first record (Q-029 builds a node per group instance).
 * A record not listed adds one node.
 */
export function nodeBounds(structure: readonly StructureNode[]): Map<string, number> {
  const bounds = new Map<string, number>();
  const visit = (nodes: readonly StructureNode[], opened: number): void => {
    nodes.forEach((node, index) => {
      // Only the first child of a group is entered together with the groups around it.
      const groups = index === 0 ? opened : 0;
      if (node.children === undefined) {
        bounds.set(node.record, Math.max(bounds.get(node.record) ?? 1, 1 + groups));
      } else {
        visit(node.children, groups + 1);
      }
    });
  };
  visit(structure, 0);
  return bounds;
}

/** Counts the nodes the record tokens of one tokenize can add, the root included. */
export class NodeBound {
  readonly max: number;
  readonly #bounds: ReadonlyMap<string, number>;
  #nodes = 1;

  constructor(bounds: ReadonlyMap<string, number>, max = MAX_TREE_NODES) {
    this.#bounds = bounds;
    this.max = Math.min(max, MAX_TREE_NODES);
  }

  /** Counts a token of record `id`; false, counting nothing, when the tree could pass `max`. */
  take(id: string): boolean {
    const next = this.#nodes + (this.#bounds.get(id) ?? 1);
    if (next > this.max) return false;
    this.#nodes = next;
    return true;
  }
}
