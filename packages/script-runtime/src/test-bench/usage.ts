import type { Node } from '@spur/edi-core';
import type { EffectiveGrammar, RecordDef, StructureNode } from '@spur/grammar';

// Section 14 test bench usage warnings (WP-205 part 2, AC11): an output field marked
// `usage: required` in the `to` grammar that the mapping never sets, and an input field marked
// `not-used` in the `from` grammar that it reads. Paths are structure paths (`SG25/LIN`: group
// and record names, no indexes) and field addresses carry no repeats (`C212.7140`), so one
// warning stands for every case and every repeat. The list is sorted, so a report's JSON is the
// same on every run (REQ-SCR-009).

/** The GraphQL `ValidationIssue` shape (section 13) of a usage warning; lower-case severity. */
export interface UsageWarningData {
  code: string;
  severity: 'warning';
  message: string;
  path?: string;
  fieldAddr?: string;
}

export const USAGE_REQUIRED_NOT_SET = 'USAGE_REQUIRED_NOT_SET';
export const USAGE_NOT_USED_READ = 'USAGE_NOT_USED_READ';
export const USAGE_READS_INCOMPLETE = 'USAGE_READS_INCOMPLETE';

const REQUIRED_MESSAGE =
  'The output field is marked usage: required, and the mapping never sets it';
const NOT_USED_MESSAGE = 'The input field is marked not-used, and the mapping reads it';
const INCOMPLETE_MESSAGE =
  'The mapping read more input fields than the test bench tracks; not-used warnings may be missing';

const key = (path: string, field: string): string => `${path}\u0000${field}`;
const join = (base: string, step: string): string => (base === '' ? step : `${base}/${step}`);
/** `C516[2]` -> `C516`; field ids hold no `[`. */
const bareField = (id: string): string => {
  const at = id.indexOf('[');
  return at === -1 ? id : id.slice(0, at);
};

/** What the produced documents hold: record structure paths, and fields set on them. */
export class OutputUsage {
  readonly records = new Set<string>();
  readonly fields = new Set<string>();
  documents = 0;

  /** Adds one produced document of the `to` type. Iterative, so deep trees are safe. */
  add(tree: Node): void {
    this.documents += 1;
    const stack: Array<[Node, string]> = (tree.c ?? []).map((c) => [c, c.rec]);
    for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
      const [node, path] = item;
      this.records.add(path);
      for (const [id, value] of Object.entries(node.f)) {
        const field = bareField(id);
        this.fields.add(key(path, field));
        if (typeof value === 'object' && !Array.isArray(value)) {
          for (const sub of Object.keys(value)) this.fields.add(key(path, `${field}.${sub}`));
        }
      }
      for (const child of node.c ?? []) stack.push([child, join(path, child.rec)]);
    }
  }
}

/**
 * `usage: required` fields the outputs never set. SPEC-Q-244 (decided): a field counts only where
 * its record is produced in some output, or where the record and every group around it are
 * mandatory (`min` of 1 or more, or `usage: required`, both read from the structure node); a
 * required sub-field counts where its composite is set or itself required. With no output
 * document there is nothing to judge, and no warning.
 */
export function requiredNotSet(grammar: EffectiveGrammar, out: OutputUsage): UsageWarningData[] {
  if (out.documents === 0) return [];
  const warnings: UsageWarningData[] = [];
  const warn = (path: string, fieldAddr: string) =>
    warnings.push({
      code: USAGE_REQUIRED_NOT_SET,
      severity: 'warning',
      message: REQUIRED_MESSAGE,
      path,
      fieldAddr,
    });
  const has = (path: string, field: string) => out.fields.has(key(path, field));
  const stack: Array<[StructureNode, string, boolean]> = (grammar.grammar.structure ?? []).map(
    (n) => [n, '', true],
  );
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const [node, base, parentMandatory] = item;
    const mandatory = parentMandatory && ((node.min ?? 0) >= 1 || node.usage === 'required');
    if (node.group !== undefined) {
      const path = join(base, node.group);
      for (const child of node.children) stack.push([child, path, mandatory]);
      continue;
    }
    const path = join(base, node.record);
    if (!mandatory && !out.records.has(path)) continue;
    const record = grammar.records.get(node.record);
    for (const field of record?.fields ?? []) {
      const required = field.usage === 'required';
      if (required && !has(path, field.id)) {
        warn(path, field.id);
        continue;
      }
      if (field.composite === undefined || (!required && !has(path, field.id))) continue;
      for (const sub of field.composite) {
        const address = `${field.id}.${sub.id}`;
        if (sub.usage === 'required' && !has(path, address)) warn(path, address);
      }
    }
  }
  return warnings;
}

function fieldUsage(record: RecordDef | undefined, address: string): boolean {
  const dot = address.indexOf('.');
  const id = dot === -1 ? address : address.slice(0, dot);
  const field = record?.fields?.find((f) => f.id === id);
  if (field === undefined) return false;
  if (field.usage === 'not-used') return true;
  if (dot === -1) return false;
  const subId = address.slice(dot + 1);
  return field.composite?.find((s) => s.id === subId)?.usage === 'not-used';
}

/**
 * `not-used` input fields the mapping read, by the record at the end of each read's structure
 * path. A field of a composite marked `not-used` is not-used too. Reads on groups, or of fields
 * the grammar does not define, give no warning.
 */
export function notUsedRead(
  grammar: EffectiveGrammar,
  reads: Iterable<readonly [string, string]>,
): UsageWarningData[] {
  const warnings: UsageWarningData[] = [];
  for (const [path, fieldAddr] of reads) {
    const recordId = path.slice(path.lastIndexOf('/') + 1);
    if (fieldUsage(grammar.records.get(recordId), fieldAddr)) {
      warnings.push({
        code: USAGE_NOT_USED_READ,
        severity: 'warning',
        message: NOT_USED_MESSAGE,
        path,
        fieldAddr,
      });
    }
  }
  return warnings;
}

/** The warning that read tracking dropped reads, so not-used warnings may be missing. */
export const readsIncomplete = (): UsageWarningData => ({
  code: USAGE_READS_INCOMPLETE,
  severity: 'warning',
  message: INCOMPLETE_MESSAGE,
});

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Sorted by code, path and field address, with duplicates removed. */
export function sortWarnings(warnings: UsageWarningData[]): UsageWarningData[] {
  const seen = new Set<string>();
  return warnings
    .filter((w) => {
      const k = `${w.code}\u0000${w.path ?? ''}\u0000${w.fieldAddr ?? ''}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort(
      (a, b) =>
        compare(a.code, b.code) ||
        compare(a.path ?? '', b.path ?? '') ||
        compare(a.fieldAddr ?? '', b.fieldAddr ?? ''),
    );
}
