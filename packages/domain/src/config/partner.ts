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
    acknowledgement: acknowledgementSettingsSchema.optional(),
    duplicateControlNumberPolicy: duplicateControlNumberPolicySchema.optional(),
  }),
);
export type PartnerAttributes = z.infer<typeof partnerAttributesSchema>;
