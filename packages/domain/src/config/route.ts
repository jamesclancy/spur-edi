import { z } from 'zod';
import { withoutSecretKeys } from './secrets.ts';

/** `route.settings`: no field is named by the spec yet, so it is an empty strict object (Q-009). */
export const routeSettingsSchema = withoutSecretKeys(z.strictObject({}));
export type RouteSettings = z.infer<typeof routeSettingsSchema>;

/** Longest merge window: one day. */
export const MAX_MERGE_WINDOW_SECONDS = 86_400;

/** `route_outbound.merge_policy` (section 8, Q-009). */
export const mergePolicySchema = withoutSecretKeys(
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('none') }),
    z.strictObject({ kind: z.literal('per-run') }),
    z.strictObject({
      kind: z.literal('window'),
      windowSeconds: z.int().min(1).max(MAX_MERGE_WINDOW_SECONDS),
    }),
  ]),
);
export type MergePolicy = z.infer<typeof mergePolicySchema>;

/** `route_inbound.unknown_partner_policy` values (REQ-PRT-001). */
export const unknownPartnerPolicySchema = z.enum(['error', 'accept']);
export type UnknownPartnerPolicy = z.infer<typeof unknownPartnerPolicySchema>;
