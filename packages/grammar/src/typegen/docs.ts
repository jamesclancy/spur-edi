// Documentation lookup by path and field (REQ-GRM-018, Q-230). TypeScript shows no JSDoc for
// string-literal path arguments, so editors (WP-511 Monaco providers) read it from here.
import type { ResolvedGrammar } from '../resolve.ts';
import {
  type CodeListSource,
  type FieldDoc,
  fieldDoc,
  modelOf,
  nodeDoc,
  nodesAt,
  type PathDoc,
  pathSteps,
  plainField,
} from './model.ts';

export interface LookupOptions {
  /** Code lists, so field documentation can list code meanings. */
  readonly codeLists?: CodeListSource;
}

/** One next step for a path prefix. */
export interface Completion {
  /** The step name to insert. */
  readonly step: string;
  /** The completed path: the prefix's parent steps plus `step`. */
  readonly path: string;
  readonly kind: 'record' | 'group';
  readonly doc: PathDoc;
}

const plainPath = (steps: readonly string[]): string => steps.join('/');

/**
 * Documentation of the node at `path` (absolute, or relative from a group or record instance;
 * filters and indexes are ignored). `undefined` when the grammar has no such path.
 */
export function pathDocs(grammar: ResolvedGrammar, path: string): PathDoc | undefined {
  const model = modelOf(grammar);
  const steps = pathSteps(path);
  const node = nodesAt(model, steps)[0];
  return node === undefined ? undefined : nodeDoc(model, node, plainPath(steps));
}

/**
 * Documentation of `field` in the record `path` selects (for a group, its first record).
 * Repetition indexes (`C516[1].5025`) are ignored. `undefined` when either is unknown.
 */
export function fieldDocs(
  grammar: ResolvedGrammar,
  path: string,
  field: string,
  options: LookupOptions = {},
): FieldDoc | undefined {
  const model = modelOf(grammar);
  const address = plainField(field);
  for (const node of nodesAt(model, pathSteps(path))) {
    const entry = model.fields.find((f) => f.record === node.record && f.address === address);
    if (entry !== undefined) return fieldDoc(model, entry, options.codeLists);
  }
  return undefined;
}

/**
 * The next steps after `prefixPath`, with their documentation. Text after the last `/` filters
 * the step names by prefix: `''` lists the top level, `'SG25/'` the children of SG25, and
 * `'SG25/L'` those starting with `L`. A prefix that is not absolute is read as relative.
 */
export function listCompletions(grammar: ResolvedGrammar, prefixPath: string): Completion[] {
  const model = modelOf(grammar);
  const cut = prefixPath.lastIndexOf('/');
  const partial = prefixPath.slice(cut + 1);
  const parentSteps = cut < 0 ? [] : pathSteps(prefixPath.slice(0, cut));
  const candidates =
    parentSteps.length === 0 ? model.roots : nodesAt(model, parentSteps).flatMap((n) => n.children);
  const out: Completion[] = [];
  for (const node of candidates) {
    if (!node.name.startsWith(partial) || out.some((c) => c.step === node.name)) continue;
    const path = plainPath([...parentSteps, node.name]);
    out.push({ step: node.name, path, kind: node.kind, doc: nodeDoc(model, node, path) });
  }
  return out;
}
