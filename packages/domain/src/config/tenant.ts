import { z } from 'zod';
import { ERROR_CODES, type ErrorCode } from '../errors.ts';
import { idSchema } from '../ids.ts';
import { withoutSecretKeys } from './secrets.ts';

/** Defaults from REQ-BLOB-003 and REQ-ACK-004, used when tenant settings leave a value out. */
export const DEFAULT_RETENTION = { payloadDays: 90, metadataDays: 400 } as const;
export const DEFAULT_ACK_SLA_MINUTES = 24 * 60;

const days = z.int().min(1).max(3650);

export const retentionSettingsSchema = z.strictObject({
  payloadDays: days.optional(),
  metadataDays: days.optional(),
});

const errorCodeSchema = z.enum(ERROR_CODES as [ErrorCode, ...ErrorCode[]]);

/** Section 16 tenant alert rules: email or webhook on error codes, partners or overdue acks. */
export const alertRuleSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  on: z
    .strictObject({
      errorCodes: z.array(errorCodeSchema).min(1).optional(),
      partnerIds: z.array(idSchema).min(1).optional(),
      ackOverdue: z.boolean().optional(),
    })
    .refine(
      (on) => on.errorCodes !== undefined || on.partnerIds !== undefined || on.ackOverdue === true,
      { message: 'An alert rule needs at least one condition' },
    ),
  notify: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('email'), to: z.array(z.email()).min(1) }),
    // Webhook URLs (for example Slack) embed a credential, so only a SecretStore reference is stored.
    z.strictObject({ kind: z.literal('webhook'), urlSecretRef: z.string().min(1) }),
  ]),
});
export type AlertRule = z.infer<typeof alertRuleSchema>;

/** `tenant.settings` */
export const tenantSettingsSchema = withoutSecretKeys(
  z.strictObject({
    retention: retentionSettingsSchema.optional(),
    defaultAckSlaMinutes: z.int().positive().max(525_600).optional(),
    alertRules: z.array(alertRuleSchema).optional(),
  }),
);
export type TenantSettings = z.infer<typeof tenantSettingsSchema>;
