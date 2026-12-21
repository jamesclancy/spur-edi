import { z } from 'zod';
import { jsonObjectSchema } from './json.ts';
import { redactSecrets, withoutSecretKeys } from './secrets.ts';

/** `code_list_entry.values`: one string per named value column (REQ-CL-001). */
export const codeListEntryValuesSchema = withoutSecretKeys(z.record(z.string().min(1), z.string()));
export type CodeListEntryValues = z.infer<typeof codeListEntryValuesSchema>;

/** `code_list_entry.values` for a list with the given columns: only those columns are allowed. */
export function codeListEntryValuesSchemaFor(columns: readonly string[]) {
  const allowed = new Set(columns);
  return codeListEntryValuesSchema.superRefine((values, ctx) => {
    for (const key of Object.keys(values)) {
      if (!allowed.has(key)) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'Not a column of this code list' });
      }
    }
  });
}

/**
 * `mapping_test_case.ctx_fixture`: the context a test case runs the mapping with
 * (REQ-SCR-011). Its fields follow the mapping SDK context, which WP-007 defines,
 * so until then it is a JSON object without secret-named keys.
 */
// SPEC-Q-016
export const mappingTestCaseCtxFixtureSchema = withoutSecretKeys(jsonObjectSchema);
export type MappingTestCaseCtxFixture = z.infer<typeof mappingTestCaseCtxFixtureSchema>;

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, 'Lower-case hex SHA-256');

/** `config_bundle.manifest`: the files in a bundle with their hashes. Secrets are never included. */
export const configBundleManifestSchema = withoutSecretKeys(
  z.strictObject({
    formatVersion: z.literal(1),
    entries: z.array(
      z.strictObject({
        path: z
          .string()
          .min(1)
          .max(512)
          .regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\\]+$/, 'Relative path inside the bundle'),
        sha256: sha256Hex,
      }),
    ),
  }),
);
export type ConfigBundleManifest = z.infer<typeof configBundleManifestSchema>;

/**
 * `audit_event.before` and `audit_event.after`: JSON image of the entity, or null
 * when there is none (create, delete). Secret-named keys are rejected; build
 * images with `auditImage`, which removes them.
 */
export const auditEventImageSchema = withoutSecretKeys(jsonObjectSchema).nullable();
export type AuditEventImage = z.infer<typeof auditEventImageSchema>;

/** Audit image of an entity with secret-named keys removed. */
export function auditImage(entity: Record<string, unknown> | null | undefined): AuditEventImage {
  if (entity === null || entity === undefined) return null;
  return auditEventImageSchema.parse(redactSecrets(entity));
}

/**
 * `grammar.body`: a JSON object. Full validation is the grammar JSON Schema in
 * packages/grammar (WP-006, frozen); domain cannot depend on it.
 */
// SPEC-Q-016
export const grammarBodyBaseSchema = withoutSecretKeys(jsonObjectSchema);
export type GrammarBody = z.infer<typeof grammarBodyBaseSchema>;
