import { type ErrorCode, SpurError } from '@spur/domain';
import { z } from 'zod';
import type { FieldValue, Node } from './types.ts';

/** Zod schema for a section 9 field value: a string, a list of repeats, or composite sub-fields. */
export const fieldValueSchema: z.ZodType<FieldValue> = z.union([
  z.string(),
  z.array(z.string()),
  z.record(z.string(), z.string()),
]);

/** Zod schema for a tree node. Unknown keys are rejected so nothing unexpected passes through. */
export const nodeSchema: z.ZodType<Node> = z.lazy(() =>
  z.strictObject({
    rec: z.string().min(1),
    f: z.record(z.string(), fieldValueSchema),
    c: z.array(nodeSchema).optional(),
  }),
);

/**
 * Deepest node nesting `parseTree` accepts, the root being depth 0. The Zod schema recurses once
 * per level, so a deeper untrusted tree would overflow the stack. Real documents nest a few
 * dozen levels at most (EDIFACT groups, XML elements).
 */
export const MAX_TREE_DEPTH = 256;

/** Most nodes `parseTree` accepts in one tree, so one sandbox output cannot exhaust memory. */
export const MAX_TREE_NODES = 1_000_000;

/** SPEC-Q-079: keys of `f` or of a composite that would reach `Object.prototype`. */
const RESERVED_KEYS = ['__proto__'];

export interface ParseTreeOptions {
  /** Error code for an invalid tree. Defaults to `MAPPING_ERROR` (a sandbox output, REQ-CON-003). */
  code?: ErrorCode;
}

/**
 * Validates a tree arriving from outside, for example a mapping sandbox's output (REQ-CON-003).
 * The error message names the location of the first problem, never a field value.
 */
export function parseTree(json: unknown, options: ParseTreeOptions = {}): Node {
  const code = options.code ?? 'MAPPING_ERROR';
  checkLimits(json, code);
  const result = nodeSchema.safeParse(json);
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => ({
    at: formatLocation(issue.path),
    code: issue.code,
  }));
  // A failed Zod parse always reports at least one issue.
  const first = issues[0] as (typeof issues)[number];
  const message = `Invalid document tree at ${first.at} (${first.code})`;
  throw new SpurError(code, message, {
    details: { issues },
  });
}

/**
 * Iterative pre-pass over untrusted input, before the recursive Zod parse: enforces
 * MAX_TREE_DEPTH and MAX_TREE_NODES and rejects reserved keys, which Zod would drop silently.
 * Shapes it does not recognise are left for Zod to report.
 */
interface Pending {
  value: unknown;
  depth: number;
  /** Parent entry and child index; the location is built only when an error is thrown. */
  parent?: Pending;
  index?: number;
}

function checkLimits(json: unknown, code: ErrorCode): void {
  const stack: Pending[] = [{ value: json, depth: 0 }];
  let nodes = 0;
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const { value, depth } = item;
    if (!isObject(value)) continue;
    nodes += 1;
    if (nodes > MAX_TREE_NODES) {
      throw limitError(
        code,
        `has more than ${MAX_TREE_NODES} nodes`,
        locate(item),
        'too_many_nodes',
      );
    }
    if (depth > MAX_TREE_DEPTH) {
      throw limitError(
        code,
        `nests deeper than ${MAX_TREE_DEPTH} levels`,
        locate(item),
        'too_deep',
      );
    }
    checkReservedKeys(value.f, item, code);
    const children = value.c;
    if (!Array.isArray(children)) continue;
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push({ value: children[index], depth: depth + 1, parent: item, index });
    }
  }
}

function locate(item: Pending): string {
  const parts: string[] = [];
  for (let at: Pending | undefined = item; at?.parent !== undefined; at = at.parent) {
    parts.push(`.c[${at.index}]`);
  }
  return `$${parts.reverse().join('')}`;
}

function checkReservedKeys(fields: unknown, item: Pending, code: ErrorCode): void {
  if (!isObject(fields)) return;
  for (const key of RESERVED_KEYS) {
    if (Object.hasOwn(fields, key)) throw reservedKeyError(code, `${locate(item)}.f.${key}`);
  }
  for (const [id, value] of Object.entries(fields)) {
    if (!isObject(value)) continue;
    for (const key of RESERVED_KEYS) {
      if (Object.hasOwn(value, key)) {
        throw reservedKeyError(code, `${locate(item)}.f.${id}.${key}`);
      }
    }
  }
}

function reservedKeyError(code: ErrorCode, at: string): SpurError {
  return limitError(code, 'uses a reserved key', at, 'reserved_key');
}

/** Message format matches the Zod failures: `Invalid document tree at <location> (...)`. */
function limitError(code: ErrorCode, reason: string, at: string, issue: string): SpurError {
  return new SpurError(code, `Invalid document tree at ${at} (${issue}: ${reason})`, {
    details: { issues: [{ at, code: issue }] },
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatLocation(path: readonly PropertyKey[]): string {
  let out = '$';
  for (const key of path) {
    out += typeof key === 'number' ? `[${key}]` : `.${String(key)}`;
  }
  return out;
}
