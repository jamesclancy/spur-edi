import { z } from 'zod';
import { ERROR_CODES, type ErrorCode } from '../errors.ts';
import { idSchema } from '../ids.ts';
import { withoutSecretKeys } from './secrets.ts';
import { webhookSubscriptionsSchema } from './webhooks.ts';

/** Defaults from REQ-BLOB-003 and REQ-ACK-004, used when tenant settings leave a value out. */
export const DEFAULT_RETENTION = { payloadDays: 90, metadataDays: 400 } as const;
export const DEFAULT_ACK_SLA_MINUTES = 24 * 60;

const days = z.int().min(1).max(3650);

export const retentionSettingsSchema = z.strictObject({
  payloadDays: days.optional(),
  metadataDays: days.optional(),
});

const errorCodeSchema = z.enum(ERROR_CODES as [ErrorCode, ...ErrorCode[]]);

/** CR-042 open point 5: at most 50 rules per tenant and 20 email recipients per rule. */
export const ALERT_RULE_LIMITS = { rules: 50, recipients: 20 } as const;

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
    z.strictObject({
      kind: z.literal('email'),
      to: z.array(z.email()).min(1).max(ALERT_RULE_LIMITS.recipients),
    }),
    // Webhook URLs (for example Slack) embed a credential, so only a SecretStore reference is
    // stored. A rule is saved before its URL (CR-042 `setAlertRuleWebhook`), so the
    // reference is absent until then and such a rule notifies nobody.
    z.strictObject({ kind: z.literal('webhook'), urlSecretRef: z.string().min(1).optional() }),
  ]),
});
export type AlertRule = z.infer<typeof alertRuleSchema>;

/** A tenant's alert rules: names are unique, since a webhook URL is kept by rule name. */
export const alertRulesSchema = z
  .array(alertRuleSchema)
  .max(ALERT_RULE_LIMITS.rules)
  .superRefine((rules, ctx) => {
    const seen = new Set<string>();
    rules.forEach((rule, i) => {
      if (seen.has(rule.name)) {
        ctx.addIssue({ code: 'custom', path: [i, 'name'], message: 'Another rule has this name' });
      }
      seen.add(rule.name);
    });
  });

/** `tenant.settings` */
export const tenantSettingsSchema = withoutSecretKeys(
  z.strictObject({
    retention: retentionSettingsSchema.optional(),
    defaultAckSlaMinutes: z.int().positive().max(525_600).optional(),
    alertRules: alertRulesSchema.optional(),
    /** CR-041, REQ-SEC-002: every user request scoped to the tenant needs MFA; absent is false. */
    mfaRequired: z.boolean().optional(),
    /**
     * CR-094, REQ-MCP-010: the MCP server may return payload content to Operators and above;
     * absent is false (Q-957: off by default).
     */
    mcpPayloadAccess: z.boolean().optional(),
    /** CR-092, REQ-API-016: event webhook subscriptions; absent means none. */
    webhooks: webhookSubscriptionsSchema.optional(),
  }),
);
export type TenantSettings = z.infer<typeof tenantSettingsSchema>;
