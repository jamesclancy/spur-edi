import type { FieldValue, Issue, Node } from '@spur/edi-core';

// The structural diff of a failing test case (section 14, section 18 "Diff output for failing
// cases"). A stable text format: one hunk per difference, in document order, so the same inputs
// always give the same text (REQ-SCR-009).
//
//   @@ document 1 lines[2]/line[1] quantity @@     a field: expected, then actual
//   -12
//   +13
//   @@ document 1 lines[3] @@                       a record or group only on one side
//   -lines
//   @@ documents @@                                the number of documents
//   -2
//   +1
//
// Node paths number children by `rec` within their container, 1-based (`SG25[3]/QTY[1]`), as in
// validation issues. Field addresses are `id`, `id.sub` for a composite and `id[n]` for a repeat.
// A value on one side only shows `(absent)` on the other.

/** What a side shows when the value is not there. */
export const ABSENT = '(absent)';

/** A produced or expected document: its type and tree. */
export interface DiffDocument {
  editype: string;
  messageType: string;
  tree: Node;
}

const hunk = (title: string, expected: string | null, actual: string | null): string[] => {
  const lines = [`@@ ${title} @@`];
  if (expected !== null) lines.push(`-${expected}`);
  if (actual !== null) lines.push(`+${actual}`);
  return lines;
};

/** Leaf values of a record's fields by field address, sorted by address. */
export function flattenFields(fields: Record<string, FieldValue>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, value] of Object.entries(fields)) {
    if (typeof value === 'string') out.set(id, value);
    else if (Array.isArray(value)) {
      for (const [i, v] of value.entries()) out.set(`${id}[${i + 1}]`, v);
    } else for (const [sub, v] of Object.entries(value)) out.set(`${id}.${sub}`, v);
  }
  return new Map([...out].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The children of a container keyed by node path step (`rec[n]`), in order. */
function keyed(node: Node): Array<[string, Node]> {
  const seen = new Map<string, number>();
  return (node.c ?? []).map((child) => {
    const n = (seen.get(child.rec) ?? 0) + 1;
    seen.set(child.rec, n);
    return [`${child.rec}[${n}]`, child];
  });
}

function nodeDiff(expected: Node, actual: Node, doc: string, path: string, out: string[]): void {
  const where = path === '' ? doc : `${doc} ${path}`;
  if (expected.rec !== actual.rec) {
    out.push(...hunk(`${where} record`, expected.rec, actual.rec));
    return;
  }
  const e = flattenFields(expected.f);
  const a = flattenFields(actual.f);
  const addresses = [...new Set([...e.keys(), ...a.keys()])].sort();
  for (const address of addresses) {
    const ev = e.get(address);
    const av = a.get(address);
    if (ev !== av) out.push(...hunk(`${where} ${address}`, ev ?? ABSENT, av ?? ABSENT));
  }
  const ec = keyed(expected);
  const ac = keyed(actual);
  const actualByKey = new Map(ac);
  const expectedKeys = new Set(ec.map(([k]) => k));
  const child = (key: string) => (path === '' ? key : `${path}/${key}`);
  for (const [key, node] of ec) {
    const other = actualByKey.get(key);
    if (other === undefined) out.push(...hunk(`${doc} ${child(key)}`, node.rec, null));
    else nodeDiff(node, other, doc, child(key), out);
  }
  for (const [key, node] of ac) {
    if (!expectedKeys.has(key)) out.push(...hunk(`${doc} ${child(key)}`, null, node.rec));
  }
  // The same children in another order: every record matched, but the sequence differs.
  const common = (list: Array<[string, Node]>, other: Set<string>) =>
    list.map(([k]) => k).filter((k) => other.has(k));
  const eOrder = common(ec, new Set(actualByKey.keys()));
  const aOrder = common(ac, expectedKeys);
  if (eOrder.join('\u0000') !== aOrder.join('\u0000')) {
    out.push(...hunk(`${where} order`, eOrder.join(', '), aOrder.join(', ')));
  }
}

/**
 * The diff of produced documents against expected ones, matched by position. Returns the hunks
 * as lines; empty when they are structurally equal.
 */
export function documentsDiff(expected: DiffDocument[], actual: DiffDocument[]): string[] {
  const out: string[] = [];
  if (expected.length !== actual.length) {
    out.push(...hunk('documents', String(expected.length), String(actual.length)));
  }
  for (let i = 0; i < Math.max(expected.length, actual.length); i += 1) {
    const doc = `document ${i + 1}`;
    const e = expected[i];
    const a = actual[i];
    if (e === undefined || a === undefined) {
      const type = (d: DiffDocument) => `${d.editype}/${d.messageType}`;
      out.push(...hunk(doc, e === undefined ? null : type(e), a === undefined ? null : type(a)));
      continue;
    }
    if (e.editype !== a.editype || e.messageType !== a.messageType) {
      out.push(
        ...hunk(`${doc} type`, `${e.editype}/${e.messageType}`, `${a.editype}/${a.messageType}`),
      );
      continue;
    }
    nodeDiff(e.tree, a.tree, doc, '', out);
  }
  return out;
}

/** One line per issue: code, severity, node path, field, line or segment and byte offset. */
export function issueLines(title: string, issues: readonly Issue[]): string[] {
  const lines = [`@@ ${title} @@`];
  for (const issue of issues) {
    const at = [
      issue.nodePath,
      issue.field,
      issue.segment === undefined ? undefined : `line ${issue.segment}`,
      issue.offset === undefined ? undefined : `byte ${issue.offset}`,
    ].filter((p) => p !== undefined);
    lines.push(
      `!${issue.code} ${issue.severity}${at.length > 0 ? ` at ${at.join(' ')}` : ''}: ${issue.message}`,
    );
  }
  return lines;
}
