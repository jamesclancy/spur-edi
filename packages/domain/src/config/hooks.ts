import { z } from 'zod';
import { withoutSecretKeys } from './secrets.ts';

/**
 * A mapping code: the rule `saveMappingDraft` applies (packages/graphql `codeSchema`): trimmed,
 * not empty, at most 100 characters.
 */
export const mappingCodeSchema = z.string().trim().min(1, 'Must not be empty').max(100);

/**
 * A hook named in configuration (CR-030 decision 4). SPEC-Q-385: a hook is a mapping whose
 * default export is a `defineHook` result. It is named by mapping code, not id, so the reference
 * survives a config bundle into another tenant, and it always runs the mapping's latest published
 * version; a hook cannot be pinned.
 */
export const hookReferenceSchema = withoutSecretKeys(
  z.strictObject({
    /** The code of the tenant's mapping that holds the hook script. */
    mapping: mappingCodeSchema.describe(
      "Code of the tenant's mapping that holds the hook script. Its latest published version runs.",
    ),
  }),
);
export type HookReference = z.infer<typeof hookReferenceSchema>;
