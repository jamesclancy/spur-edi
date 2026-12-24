// The semantic compare of grammar trees (section 9 "Tree model") for `csv`, `fixed` and XML read
// with a grammar (specs/holdout-format.md "Compare rules", CR-037 section 14). Ignore entries
// are section 9 paths from the root's children, group names included, with a field address.
import type { FieldValue, Node } from '@spur/edi-core';
import { type IgnoreRule, picks } from './ignore.ts';

/** A record or group name safe for a symptom: a grammar id, never a value. */
const SAFE_NAME = /^[A-Za-z_@][\w.:-]{0,63}$/;
const named = (rec: string) => (SAFE_NAME.test(rec) ? ` ${rec}` : '');

/** A field address: `id`, `id.sub` or `id[n]` (section 9, `C516[1].5025` style). */
const ADDRESS = /^([^.[\]]+)(?:\[([1-9]\d*)\])?(?:\.([^.[\]]+))?$/;

/** Whether `field` is an address this compare can apply. */
export const isFieldAddress = (field: string): boolean => ADDRESS.test(field);

function dropField(f: Record<string, FieldValue>, field: string): void {
  const [, id = '', index, sub] = ADDRESS.exec(field) ?? [];
  if (!Object.hasOwn(f, id)) return;
  const value = f[id] as FieldValue;
  if (index === undefined && sub === undefined) {
    delete f[id];
  } else if (index !== undefined && Array.isArray(value)) {
    const i = Number(index) - 1;
    if (i < value.length) f[id] = value.map((v, j) => (j === i ? '' : v));
  } else if (sub !== undefined && typeof value === 'object' && !Array.isArray(value)) {
    const { [sub]: _dropped, ...rest } = value;
    f[id] = rest;
  }
}

/** Applies one ignore rule to the tree, in place. */
export function dropTree(root: Node, rule: IgnoreRule): void {
  apply(root, rule.steps, rule);
}

function apply(parent: Node, steps: IgnoreRule['steps'], rule: IgnoreRule): void {
  const [step, ...rest] = steps;
  if (step === undefined || parent.c === undefined) return;
  const matches = parent.c.filter((c) => c.rec === step.name);
  const hits = new Set(matches.filter((_, i) => picks(step.index, i, matches.length)));
  if (rest.length > 0) {
    for (const hit of hits) apply(hit, rest, rule);
    return;
  }
  if (rule.field === undefined) {
    // Without `?` the node stays, so its presence is still compared.
    parent.c = rule.optional
      ? parent.c.filter((c) => !hits.has(c))
      : parent.c.map((c) => (hits.has(c) ? { rec: c.rec, f: {} } : c));
    return;
  }
  for (const hit of hits) dropField(hit.f, rule.field);
}

/** Canonical text of a subtree: field keys sorted, children in order. */
function key(node: Node): string {
  const sorted = (v: unknown): unknown =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, x]) => [k, sorted(x)]),
        )
      : v;
  return JSON.stringify([node.rec, sorted(node.f), (node.c ?? []).map(key)]);
}

const sameRecord = (a: Node, b: Node) =>
  a.rec === b.rec && key({ rec: a.rec, f: a.f }) === key({ rec: b.rec, f: b.f });

function firstDifference(got: Node, want: Node): string | undefined {
  const stack: [Node, Node][] = [[got, want]];
  for (let pair = stack.pop(); pair !== undefined; pair = stack.pop()) {
    const [a, b] = pair;
    const at = `differs (semantic compare at record${named(b.rec)})`;
    if (!sameRecord(a, b)) return at;
    const ac = a.c ?? [];
    const bc = b.c ?? [];
    const pending: [Node, Node][] = [];
    for (let i = 0; i < Math.max(ac.length, bc.length); i++) {
      const x = ac[i];
      const y = bc[i];
      if (x === undefined || y === undefined) {
        return `differs (semantic compare at record${named((y ?? x ?? b).rec)})`;
      }
      pending.push([x, y]);
    }
    stack.push(...pending.reverse());
  }
  return undefined;
}

// SPEC-Q-415 point 2: the multiset is the root's children.
/**
 * Compares two grammar trees: in order, or the root's children as a multiset (the records and
 * groups of a merged file, CR-037 section 14). A symptom fragment, or undefined when equal.
 */
export function compareTrees(got: Node, want: Node, unordered: boolean): string | undefined {
  if (!unordered) return firstDifference(got, want);
  if (!sameRecord(got, want)) return `differs (semantic compare at record${named(want.rec)})`;
  const counts = new Map<string, number>();
  for (const child of got.c ?? []) counts.set(key(child), (counts.get(key(child)) ?? 0) + 1);
  for (const child of want.c ?? []) {
    const k = key(child);
    const left = counts.get(k) ?? 0;
    if (left === 0) return `differs (unordered compare: record${named(child.rec)} has no match)`;
    counts.set(k, left - 1);
  }
  if ((got.c ?? []).length !== (want.c ?? []).length) {
    return 'differs (unordered compare: the produced file has more records)';
  }
  return undefined;
}
