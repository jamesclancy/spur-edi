import type { Node } from '../tree/types.ts';
import type { PathFilter, PathStep } from './ast.ts';
import { compilePath, type PathInput } from './cache.ts';
import { getField } from './fields.ts';

/** A selected node and the node whose `c` holds it. */
export interface Selected {
  readonly node: Node;
  readonly parent: Node;
}

/**
 * Q-029: a filter compares a field to a literal; a comparison with an absent field is false for
 * both `=` and `!=`.
 */
export function filterMatches(node: Node, filter: PathFilter): boolean {
  const value = getField(node, filter.address);
  if (value === null) return false;
  return filter.op === '=' ? value === filter.value : value !== filter.value;
}

/** Children of `parent` with the step's name that pass all of its filters, in document order. */
export function filteredChildren(parent: Node, step: PathStep): Node[] {
  return (parent.c ?? []).filter(
    (child) => child.rec === step.name && step.filters.every((f) => filterMatches(child, f)),
  );
}

/** The step's matches under one parent: filters first, then the 1-based index (Q-029). */
export function stepMatches(parent: Node, step: PathStep): Node[] {
  const filtered = filteredChildren(parent, step);
  if (step.index === undefined) return filtered;
  const pick = step.index === 'last' ? filtered.at(-1) : filtered[step.index - 1];
  return pick === undefined ? [] : [pick];
}

/** Every match with its parent, in document order. */
export function selectEntries(context: Node, path: PathInput): Selected[] {
  let current: Selected[] = [{ node: context, parent: context }];
  for (const step of compilePath(path).steps) {
    current = current.flatMap(({ node }) =>
      stepMatches(node, step).map((child) => ({ node: child, parent: node })),
    );
  }
  return current;
}

/**
 * Nodes matching a path, in document order. Steps select among the children of `context`: from
 * the root for an absolute path, from any node for a relative one (Q-029).
 */
export function select(context: Node, path: PathInput): Node[] {
  return selectEntries(context, path).map((entry) => entry.node);
}

/** The first node matching a path, or `null`. */
export function selectOne(context: Node, path: PathInput): Node | null {
  return select(context, path)[0] ?? null;
}

/** Number of nodes matching a path. */
export function count(context: Node, path: PathInput): number {
  return selectEntries(context, path).length;
}
