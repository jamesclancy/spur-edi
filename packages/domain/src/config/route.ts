import { z } from 'zod';
import { hookReferenceSchema } from './hooks.ts';
import { withoutSecretKeys } from './secrets.ts';

/**
 * The filter hook of one outbound leg (CR-030 decision 4). SPEC-Q-386: `route_outbound` has no
 * settings column, so a leg's filter hook lives in `route.settings`, naming the leg by its `seq`
 * (as acknowledgement legs are named in bundles), which survives a save with new leg ids.
 */
export const outboundLegFilterSchema = z.strictObject({
  /** The `seq` of an outbound leg of this route; the config compiler checks the leg exists. */
  seq: z.int().positive(),
  hook: hookReferenceSchema,
});
export type OutboundLegFilter = z.infer<typeof outboundLegFilterSchema>;

/** Filter hooks of a route's outbound legs, each leg at most once (SPEC-Q-386). */
export const outboundLegFiltersSchema = z
  .array(outboundLegFilterSchema)
  .superRefine((list, ctx) => {
    const seen = new Set<number>();
    list.forEach((filter, i) => {
      if (seen.has(filter.seq)) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'seq'],
          message: `Outbound leg ${filter.seq} already has a filter hook`,
        });
      }
      seen.add(filter.seq);
    });
  });

/** `route.settings` (Q-009): a strict object; its only field is `outboundLegFilters` (Q-386). */
export const routeSettingsSchema = withoutSecretKeys(
  z.strictObject({ outboundLegFilters: outboundLegFiltersSchema.optional() }),
);
export type RouteSettings = z.infer<typeof routeSettingsSchema>;

/** Longest merge window: one day. */
export const MAX_MERGE_WINDOW_SECONDS = 86_400;

/** Most documents in one merge batch (CR-040 open point 1). A leg may set a lower `maxDocuments`. */
export const MAX_MERGE_DOCUMENTS = 5_000;

/**
 * Most bytes of serialized documents in one merge batch (CR-040 open point 1): 40 MB, below the
 * 50 MB file cap of NFR-06, which leaves room for the envelope. A leg may set a lower `maxBytes`.
 */
export const MAX_MERGE_BYTES = 40 * 1024 * 1024;

/** The optional cap of a merging leg (CR-040 section 1); absent keys mean the platform defaults. */
const mergeCapShape = {
  maxDocuments: z.int().min(1).max(MAX_MERGE_DOCUMENTS).optional(),
  maxBytes: z.int().min(1).max(MAX_MERGE_BYTES).optional(),
};

/** `route_outbound.merge_policy` (section 8, Q-009, CR-040). */
export const mergePolicySchema = withoutSecretKeys(
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('none') }),
    z.strictObject({ kind: z.literal('per-run'), ...mergeCapShape }),
    z.strictObject({
      kind: z.literal('window'),
      windowSeconds: z.int().min(1).max(MAX_MERGE_WINDOW_SECONDS),
      ...mergeCapShape,
    }),
  ]),
);
export type MergePolicy = z.infer<typeof mergePolicySchema>;

/** The cap of a merge batch under `policy`: the leg's values, or the platform defaults (CR-040). */
export function mergeBatchCap(policy: Exclude<MergePolicy, { kind: 'none' }>): {
  maxDocuments: number;
  maxBytes: number;
} {
  return {
    maxDocuments: Math.min(policy.maxDocuments ?? MAX_MERGE_DOCUMENTS, MAX_MERGE_DOCUMENTS),
    maxBytes: Math.min(policy.maxBytes ?? MAX_MERGE_BYTES, MAX_MERGE_BYTES),
  };
}

/** `route_inbound.unknown_partner_policy` values (REQ-PRT-001). */
export const unknownPartnerPolicySchema = z.enum(['error', 'accept']);
export type UnknownPartnerPolicy = z.infer<typeof unknownPartnerPolicySchema>;
