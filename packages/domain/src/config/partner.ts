import { z } from 'zod';
import { idSchema } from '../ids.ts';
import { withoutSecretKeys } from './secrets.ts';

/** REQ-ACK-002: when to send an acknowledgement. */
export const ackWhenSchema = z.enum(['always', 'on-error', 'never']);

const ackCommon = {
  when: ackWhenSchema,
  /** The route_outbound leg that delivers the acknowledgement; unset means the reply leg. */
  outboundLegId: idSchema.optional(),
};

/** REQ-ACK-001/002: which acknowledgement the engine generates for this partner. */
export const acknowledgementSettingsSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('x12-997'), ta1: z.boolean().optional(), ...ackCommon }),
  z.strictObject({ kind: z.literal('x12-999'), ta1: z.boolean().optional(), ...ackCommon }),
  z.strictObject({
    kind: z.literal('edifact-contrl'),
    level: z.enum(['interchange', 'message']),
    ...ackCommon,
  }),
]);
export type AcknowledgementSettings = z.infer<typeof acknowledgementSettingsSchema>;

/** REQ-ENV-004: what a repeated inbound control number does. */
export const duplicateControlNumberPolicySchema = z.enum(['warn', 'error']);

/** `partner.attributes` */
export const partnerAttributesSchema = withoutSecretKeys(
  z.strictObject({
    /** REQ-ACK-001/002: what we send to the partner. */
    acknowledgement: acknowledgementSettingsSchema.optional().meta({
      title: 'Acknowledgement we send',
      description: 'The acknowledgement we send the partner for the files it sends us.',
    }),
    /** REQ-ACK-004 (CR-032): the partner answers our X12 and EDIFACT files. Absent means false. */
    acknowledgesOurFiles: z
      .boolean()
      .optional()
      // `default` is for the console form only: it shows a checkbox. No Zod default, so the key
      // is not written into every partner and bundle.
      .meta({
        title: 'Partner acknowledges our files',
        description:
          'The partner sends an acknowledgement for each X12 and EDIFACT file we send it. Only then is one expected and can it become overdue.',
        default: false,
      }),
    duplicateControlNumberPolicy: duplicateControlNumberPolicySchema.optional(),
  }),
);
export type PartnerAttributes = z.infer<typeof partnerAttributesSchema>;

/**
 * `membership.scope` (CR-090, REQ-SEC-015): the partners and partner groups a scoped membership
 * may see and act on. A null column is the whole tenant.
 */
export const membershipScopeSchema = z
  .object({
    partnerIds: z.array(idSchema).optional(),
    partnerGroupIds: z.array(idSchema).optional(),
  })
  .strict();
export type MembershipScope = z.infer<typeof membershipScopeSchema>;
