// `ignore` entries of an expected outbound file (specs/holdout-format.md "Compare rules").
// SPEC-Q-287 point 4: an entry is a node path in section 9 syntax, optionally followed by `:` and
// a field. Without the leg's grammar, group steps cannot be resolved, so the last step names the
// record (an EDI segment tag or a JSON key) and earlier steps narrow JSON objects only. An EDI
// field is positional (`2` or `2.1`, 1-based); a JSON field is a key. With a grammar (CR-037
// section 14) the steps are the tree's group and record names from the root, and the field a
// field address of the grammar. A trailing `?` marks a value that may be absent.
import { UsageError } from '../errors.ts';

export interface IgnoreStep {
  name: string;
  /** 1-based occurrence, or `last`; none means every occurrence. */
  index?: number | 'last';
}

export interface IgnoreRule {
  steps: IgnoreStep[];
  field?: string;
  /** CR-037 section 14: the entry ended in `?`; removed where present, presence not compared. */
  optional?: true;
}

const STEP = /^([^[\]/:]+)(?:\[(\d+|last)\])?$/;

/** Parses one `ignore` entry; a UsageError (exit 2) when it is malformed. */
export function parseIgnore(raw: string): IgnoreRule {
  const optional = raw.endsWith('?');
  const entry = optional ? raw.slice(0, -1) : raw;
  const colon = entry.lastIndexOf(':');
  const path = colon === -1 ? entry : entry.slice(0, colon);
  const field = colon === -1 ? undefined : entry.slice(colon + 1);
  if (field !== undefined && field === '')
    throw new UsageError('An ignore entry has an empty field');
  const steps = path.split('/').map((step): IgnoreStep => {
    const match = STEP.exec(step);
    if (match === null) throw new UsageError('An ignore entry is not a node path');
    const [, name = '', index] = match;
    if (index === undefined) return { name };
    const n: number | 'last' = index === 'last' ? 'last' : Number(index);
    if (n === 0) throw new UsageError('An ignore entry index starts at 1');
    return { name, index: n };
  });
  return {
    steps,
    ...(field === undefined ? {} : { field }),
    ...(optional ? { optional: true as const } : {}),
  };
}

/** Whether occurrence `i` (0-based) of `total` is picked by `index`. */
export function picks(index: IgnoreStep['index'], i: number, total: number): boolean {
  if (index === undefined) return true;
  if (index === 'last') return i === total - 1;
  return i === index - 1;
}
