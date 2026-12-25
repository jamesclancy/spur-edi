import { z } from 'zod';
import { commonOutboundShape, inboundSettingsSchema } from '../common-settings.ts';
import type { SecretField } from '../types.ts';

// Section 11 row `as2`, REQ-CH-010: Transfer Family profiles, agreements and connectors do the
// AS2 work and are referenced here by id. Ids are checked for shape only. There are no secret
// fields: certificates and keys live in Transfer Family, never in Spur (REQ-DB-006).

export const AS2_CHANNEL_TYPE = 'as2';

/** A Transfer Family resource id: a one-letter prefix, a dash and 17 lower-case hex digits. */
const transferId = (prefix: string, what: string) =>
  z.string().regex(new RegExp(`^${prefix}-[0-9a-f]{17}$`), `Not a Transfer Family ${what} id`);

export const as2ConnectorIdSchema = transferId('c', 'connector');
export const as2AgreementIdSchema = transferId('a', 'agreement');
export const as2ServerIdSchema = transferId('s', 'server');
export const as2ProfileIdSchema = transferId('p', 'profile');

const profileShape = {
  /** Our own AS2 profile (the local station). */
  localProfileId: as2ProfileIdSchema,
  /** The trading partner's AS2 profile. */
  partnerProfileId: as2ProfileIdSchema,
};

/**
 * Outbound `as2`: the connector sends the stored outbound object. Strict, so any extra field,
 * certificate or key material included, is refused with CONFIG_INVALID by the registry.
 */
export const as2OutboundSettingsSchema = z.strictObject({
  ...commonOutboundShape,
  connectorId: as2ConnectorIdSchema,
  ...profileShape,
  /** Whether the partner returns an MDN; the local stub sends none when false. */
  mdnExpected: z.boolean().default(true),
});
export type As2OutboundSettings = z.infer<typeof as2OutboundSettingsSchema>;

/**
 * Inbound `as2`: the agreement on the server writes received payloads into the channel's inbox
 * prefix (section 7). The common inbound fields apply to the local stub's inbox folder.
 */
export const as2InboundSettingsSchema = inboundSettingsSchema({
  agreementId: as2AgreementIdSchema,
  serverId: as2ServerIdSchema,
  ...profileShape,
});
export type As2InboundSettings = z.infer<typeof as2InboundSettingsSchema>;

/** None: Transfer Family holds the certificates (REQ-CH-010). */
export const AS2_SECRET_FIELDS: readonly SecretField[] = [];
