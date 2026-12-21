import { SpurError } from '@spur/domain';
import type { Node } from '../tree/types.ts';
import type { PathStep } from './ast.ts';
import { compilePath, type PathInput } from './cache.ts';
import { setField } from './fields.ts';
import {
  filteredChildren,
  filterMatches,
  selectEntries,
  selectOne,
  stepMatches,
} from './select.ts';

/** Field address to value; `null` removes the field. */
export type TreeFields = Readonly<Record<string, string | null>>;

/** Writes each field of `fields` on `node`. */
export function applyFields(node: Node, fields: TreeFields): void {
  for (const [address, value] of Object.entries(fields)) setField(node, address, value);
}

/**
 * Appends a node at `path` (section 10 `add`). Each parent step uses its first existing match and
 * creates a group node when there is none; the last step always creates a node. A created node
 * gets the step's `=` filter fields, then `fields`. Throws `MAPPING_ERROR` when a step cannot be
 * satisfied by a new node (a `!=` filter, or an index other than the next free position).
 */
export function addPath(root: Node, path: PathInput, fields?: TreeFields): Node {
  const steps = compilePath(path).steps;
  let current = root;
  steps.forEach((step, i) => {
    const existing = i < steps.length - 1 ? stepMatches(current, step)[0] : undefined;
    current = existing ?? createChild(current, step, i + 1);
  });
  if (fields !== undefined) applyFields(current, fields);
  return current;
}

/** Updates the first node matching `path`, or adds it (section 10 `set`). */
export function setPath(root: Node, path: PathInput, fields: TreeFields): Node {
  const existing = selectOne(root, path);
  if (existing === null) return addPath(root, path, fields);
  applyFields(existing, fields);
  return existing;
}

/** Removes every node matching `path` and returns how many were removed (section 10 `remove`). */
export function removePath(root: Node, path: PathInput): number {
  const entries = selectEntries(root, path);
  for (const { node, parent } of entries) {
    const siblings = parent.c as Node[];
    siblings.splice(siblings.indexOf(node), 1);
  }
  return entries.length;
}

function createChild(parent: Node, step: PathStep, stepNumber: number): Node {
  if (typeof step.index === 'number') {
    const next = filteredChildren(parent, step).length + 1;
    if (step.index !== next) {
      throw new SpurError('MAPPING_ERROR', `Path step ${stepNumber} index cannot be created`, {
        details: { step: stepNumber, index: step.index, nextIndex: next },
      });
    }
  }
  const node: Node = { rec: step.name, f: {} };
  for (const filter of step.filters) {
    if (filter.op === '=') setField(node, filter.address, filter.value);
  }
  if (!step.filters.every((filter) => filterMatches(node, filter))) {
    throw new SpurError('MAPPING_ERROR', `Path step ${stepNumber} filters cannot be satisfied`, {
      details: { step: stepNumber },
    });
  }
  insertChild(parent, node);
  return node;
}

/** Inserts after the last sibling with the same `rec`, so repeats stay together; else appends. */
function insertChild(parent: Node, node: Node): void {
  parent.c ??= [];
  let at = parent.c.length;
  for (let i = parent.c.length - 1; i >= 0; i -= 1) {
    if ((parent.c[i] as Node).rec === node.rec) {
      at = i + 1;
      break;
    }
  }
  parent.c.splice(at, 0, node);
}
