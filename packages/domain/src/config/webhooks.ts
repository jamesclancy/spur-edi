import { z } from 'zod';
import { idSchema } from '../ids.ts';

// Event webhook subscriptions (REQ-API-016, CR-092, Q-961, Q-962), kept in `tenant.settings`
// like alert rules. A subscription carries only a SecretStore reference; the URL and the signing
// secrets live in that one SecretStore value (`webhookSecretValueSchema`), never here.

/** The document events a subscription can ask for (CR-092 open point 2). */
export const WEBHOOK_EVENT_TYPES = [
  'received',
  'translated',
  'sent',
  'acknowledged',
  'failed',
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

/** CR-092: 20 subscriptions per tenant; Q-962: the old secret keeps signing for 24 hours. */
export const WEBHOOK_LIMITS = {
  subscriptions: 20,
  partnerIds: 100,
  messageTypes: 100,
  rotationHours: 24,
  urlLength: 2048,
} as const;

/**
 * The SecretStore ref of a subscription's URL and secrets: `webhook/<tenant>/<uuid>`, lower case.
 * Every change writes a new ref (Q-962), so a value is never overwritten in place.
 */
export const WEBHOOK_SECRET_REF =
  /^webhook\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const unique = <T>(values: readonly T[]) => new Set(values).size === values.length;

export const webhookSubscriptionSchema = z.strictObject({
  id: idSchema,
  name: z.string().trim().min(1).max(100),
  events: z.array(z.enum(WEBHOOK_EVENT_TYPES)).min(1).refine(unique, 'Each event may appear once'),
  partnerIds: z.array(idSchema).min(1).max(WEBHOOK_LIMITS.partnerIds).optional(),
  messageTypes: z
    .array(z.string().trim().min(1).max(35))
    .min(1)
    .max(WEBHOOK_LIMITS.messageTypes)
    .optional(),
  includeTest: z.boolean(),
  active: z.boolean(),
  /** Holds `url` and the signing secrets; the value may not exist yet (nothing set). */
  secretRef: z.string().regex(WEBHOOK_SECRET_REF),
  /** True once `setWebhookUrl` stored a URL. */
  urlSet: z.boolean(),
  /** While a rotation runs: when the previous secret stops signing. */
  rotationEndsAt: z.iso.datetime().optional(),
});
export type WebhookSubscription = z.infer<typeof webhookSubscriptionSchema>;

/** A tenant's subscriptions: at most 20, ids unique. */
export const webhookSubscriptionsSchema = z
  .array(webhookSubscriptionSchema)
  .max(WEBHOOK_LIMITS.subscriptions)
  .refine((subs) => unique(subs.map((s) => s.id)), 'Subscription ids must be unique');

/**
 * The SecretStore value at a subscription's `secretRef` (Q-962). `previousSecret` signs as well
 * until `previousSecretEndsAt`, and not after it.
 */
export const webhookSecretValueSchema = z.strictObject({
  url: z.string().optional(),
  secret: z.string().optional(),
  previousSecret: z.string().optional(),
  previousSecretEndsAt: z.iso.datetime().optional(),
});
export type WebhookSecretValue = z.infer<typeof webhookSecretValueSchema>;
