import { CriticalityLevel, diff } from '@graphql-inspector/core';
import { buildSchema } from 'graphql';
import { z } from 'zod';

/**
 * `apps/api/schema-changes.json`: breaking schema changes that an approved change request
 * allows (REQ-API-001). Each entry names the CR, the graphql-inspector change type and the
 * schema path, for example `{ "cr": "CR-003", "type": "FIELD_REMOVED", "path": "Partner.code" }`.
 */
export const schemaChangesSchema = z.strictObject({
  description: z.string().optional(),
  changes: z.array(
    z.strictObject({
      cr: z.string().regex(/^CR-\d{3,}$/, 'A change request id such as CR-001'),
      type: z.string().min(1),
      path: z.string().min(1),
    }),
  ),
});
export type SchemaChanges = z.infer<typeof schemaChangesSchema>;

export interface BreakingChange {
  type: string;
  path: string;
  message: string;
}

/** True when the change request file says it is approved (`Status: approved`). */
export function isApprovedCr(markdown: string): boolean {
  return /^.*\bStatus:\s*approved\b/im.test(markdown);
}

/**
 * The file of change request `cr` among the names in specs/cr: `CR-089.md` or a titled
 * `CR-089-email-invitations.md`; null when there is none.
 */
export function crFileName(cr: string, names: readonly string[]): string | null {
  return (
    names.find((n) => n === `${cr}.md` || (n.startsWith(`${cr}-`) && n.endsWith('.md'))) ?? null
  );
}

/**
 * Breaking changes from `oldSdl` to `newSdl` that no entry under an approved change
 * request allows. An empty result means the change may merge.
 */
export async function unapprovedBreakingChanges(
  oldSdl: string,
  newSdl: string,
  allowed: SchemaChanges,
  isApproved: (cr: string) => boolean,
): Promise<BreakingChange[]> {
  const changes = await diff(buildSchema(oldSdl), buildSchema(newSdl));
  return changes
    .filter((c) => c.criticality.level === CriticalityLevel.Breaking)
    .map((c) => ({ type: String(c.type), path: c.path ?? '', message: c.message }))
    .filter(
      (c) =>
        !allowed.changes.some((a) => a.type === c.type && a.path === c.path && isApproved(a.cr)),
    );
}
