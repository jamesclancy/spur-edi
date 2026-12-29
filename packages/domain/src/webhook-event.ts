import { v5 as uuidv5 } from 'uuid';
import { z } from 'zod';
import { WEBHOOK_EVENT_TYPES, type WebhookEventType } from './config/webhooks.ts';
import { ERROR_CODES, type ErrorCode } from './errors.ts';
import { idSchema, SPUR_ID_NAMESPACE, uuidV5Schema } from './ids.ts';
import {
  ackStateSchema,
  artifactKindSchema,
  directionSchema,
  stageSchema,
  statusSchema,
} from './vocab.ts';

// The document events of event webhooks (REQ-API-016, CR-092, Q-961). An event carries ids and
// metadata only: never payload content, a tree, a blob key, a file name or an error message.

/** CR-092 section 2: one `webhook` job holds at most 200 events and 200 KB. */
export const WEBHOOK_JOB_LIMITS = { events: 200, bytes: 200 * 1024 } as const;

/**
 * The longest text field of an event. 1,000 is what the translate step keeps of a mapping's
 * reference (`MAX_TEXT` in packages/engine), so a business ref that reaches an artifact fits.
 * Partner codes, message types and control refs have no bound at their source; the indexer drops
 * an event whose value is longer rather than failing its subscription's job.
 */
export const WEBHOOK_EVENT_LIMITS = { textLength: 1_000 } as const;

const ref = z.string().min(1).max(WEBHOOK_EVENT_LIMITS.textLength);

/** One document event (REQ-API-016). Unknown keys are rejected, so nothing else can ride along. */
export const webhookEventSchema = z.strictObject({
  /** UUIDv5 of artifact id, event type and version: a redelivered change gives the same id. */
  id: uuidV5Schema,
  type: z.enum(WEBHOOK_EVENT_TYPES),
  /** When the change happened: the artifact's `updatedAt`. */
  at: z.iso.datetime(),
  artifactId: idSchema,
  kind: artifactKindSchema,
  direction: directionSchema,
  /** Partner codes from the config snapshot, not ids. */
  fromPartner: ref.optional(),
  toPartner: ref.optional(),
  messageType: ref.optional(),
  businessRef: ref.optional(),
  controlRef: ref.optional(),
  stage: stageSchema,
  status: statusSchema,
  ackState: ackStateSchema,
  /** The typed error code; never the message or details. */
  errorCode: z.enum(ERROR_CODES as [ErrorCode, ...ErrorCode[]]).optional(),
  test: z.boolean(),
});
export type WebhookEvent = z.infer<typeof webhookEventSchema>;

/** The canonical string an event id is derived from. */
export function webhookEventIdName(
  artifactId: string,
  type: WebhookEventType,
  version: number,
): string {
  return `${artifactId.toLowerCase()}|webhook|${type}|${version}`;
}

/** UUIDv5 of artifact id, event type and the change's version (REQ-CON-007). */
export function webhookEventId(
  artifactId: string,
  type: WebhookEventType,
  version: number,
): string {
  return uuidv5(webhookEventIdName(artifactId, type, version), SPUR_ID_NAMESPACE);
}

/** UTF-8 bytes of a string; domain has no `TextEncoder` or `Buffer` in its lib. */
export function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** UTF-8 bytes of a value as JSON. */
export const jsonBytes = (value: unknown): number => utf8Bytes(JSON.stringify(value));

/**
 * The job message of the `webhook` queue (CR-092 section 2): one subscription's events of one
 * stream batch. `attempt` is 0 on the first delivery, as for every other job (REQ-ENG-002).
 */
export const webhookJobSchema = z
  .strictObject({
    type: z.literal('webhook'),
    tenantId: idSchema,
    subscriptionId: idSchema,
    attempt: z.int().nonnegative(),
    firstAttemptAt: z.iso.datetime(),
    events: z.array(webhookEventSchema).min(1).max(WEBHOOK_JOB_LIMITS.events),
  })
  .refine((job) => jsonBytes(job) <= WEBHOOK_JOB_LIMITS.bytes, {
    message: `A webhook job holds at most ${WEBHOOK_JOB_LIMITS.bytes} bytes`,
  });
export type WebhookJob = z.infer<typeof webhookJobSchema>;

/** Q-961: retries wait 30 s, doubling, at most 900 s, for 24 hours after the first attempt. */
export const WEBHOOK_RETRY = {
  firstDelaySeconds: 30,
  maxDelaySeconds: 900,
  windowHours: 24,
} as const;

/** The delay before attempt `attempt + 1`, after attempt `attempt` failed. */
export function webhookRetryDelaySeconds(attempt: number): number {
  const doubled = WEBHOOK_RETRY.firstDelaySeconds * 2 ** Math.min(Math.max(attempt, 0), 10);
  return Math.min(WEBHOOK_RETRY.maxDelaySeconds, doubled);
}

/**
 * The id of one delivery, the `Spur-Webhook-Id` header (Q-962): UUIDv5 of the subscription, the
 * first attempt's time and the event ids, so every attempt of one job carries the same id.
 */
export function webhookDeliveryId(
  job: Pick<WebhookJob, 'subscriptionId' | 'firstAttemptAt' | 'events'>,
): string {
  const events = job.events.map((e) => e.id).join(',');
  const name = `${job.subscriptionId.toLowerCase()}|webhook-delivery|${job.firstAttemptAt}|${events}`;
  return uuidv5(name, SPUR_ID_NAMESPACE);
}

/**
 * The delivery log (CR-092 section 4): one state entry per attempt, kept 7 days, in namespace
 * `sys.webhook.<subscriptionId>`. The port lists no state entries, so attempts are numbered: the
 * counter entry `seq` holds the latest number and attempt `n` is under key `a.<n>`. Q-1005
 */
export const WEBHOOK_DELIVERY_LOG = { ttlSeconds: 7 * 24 * 60 * 60, seqKey: 'seq' } as const;

export const webhookLogNamespace = (subscriptionId: string): string =>
  `sys.webhook.${subscriptionId.toLowerCase()}`;

export const webhookLogKey = (n: number): string => `a.${n}`;

export const WEBHOOK_OUTCOMES = ['delivered', 'retrying', 'failed', 'refused'] as const;

/** One recorded attempt: status and a typed error code, never a response body or a URL. */
export const webhookDeliverySchema = z.strictObject({
  /** UUIDv5 of the delivery id and the attempt. */
  id: uuidV5Schema,
  at: z.iso.datetime(),
  attempt: z.int().nonnegative(),
  events: z.int().positive(),
  /** The HTTP status, or null when no answer arrived. */
  status: z.int().min(100).max(599).nullable(),
  outcome: z.enum(WEBHOOK_OUTCOMES),
  error: z.enum(ERROR_CODES as [ErrorCode, ...ErrorCode[]]).nullable(),
});
export type WebhookDelivery = z.infer<typeof webhookDeliverySchema>;

/** The log entry id of attempt `attempt` of delivery `deliveryId`. */
export const webhookAttemptId = (deliveryId: string, attempt: number): string =>
  uuidv5(`${deliveryId}|attempt|${attempt}`, SPUR_ID_NAMESPACE);
