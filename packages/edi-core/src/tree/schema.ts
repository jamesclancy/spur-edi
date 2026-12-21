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

export interface ParseTreeOptions {
  /** Error code for an invalid tree. Defaults to `MAPPING_ERROR` (a sandbox output, REQ-CON-003). */
  code?: ErrorCode;
}

/**
 * Validates a tree arriving from outside, for example a mapping sandbox's output (REQ-CON-003).
 * The error message names the location of the first problem, never a field value.
 */
export function parseTree(json: unknown, options: ParseTreeOptions = {}): Node {
  const result = nodeSchema.safeParse(json);
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => ({
    at: formatLocation(issue.path),
    code: issue.code,
  }));
  // A failed Zod parse always reports at least one issue.
  const first = issues[0] as (typeof issues)[number];
  const message = `Invalid document tree at ${first.at} (${first.code})`;
  throw new SpurError(options.code ?? 'MAPPING_ERROR', message, {
    details: { issues },
  });
}

function formatLocation(path: readonly PropertyKey[]): string {
  let out = '$';
  for (const key of path) {
    out += typeof key === 'number' ? `[${key}]` : `.${String(key)}`;
  }
  return out;
}
