import { randomBytes } from 'node:crypto';
import {
  type ClockLike,
  isSpurError,
  newId,
  SpurError,
  WEBHOOK_DELIVERY_LOG,
  WEBHOOK_LIMITS,
  WEBHOOK_SECRET_REF,
  type WebhookDelivery,
  type WebhookEventType,
  type WebhookJob,
  type WebhookSecretValue,
  type WebhookSubscription,
  webhookDeliverySchema,
  webhookEventId,
  webhookLogKey,
  webhookLogNamespace,
  webhookSecretValueSchema,
  webhookSubscriptionSchema,
} from '@spur/domain';
import type { AuditEntry } from './audit.ts';
import type { BaseLogger } from './log.ts';
import type { WebhookSubscriptionRec } from './records.ts';
import { type UserErrorShape, validate } from './schema/common.ts';
import type { SourceResult } from './sources/index.ts';

// Event webhook subscriptions (WP-811, CR-092, Q-962), shared by the mock and Postgres sources.
// The URL and the signing secrets live only in the SecretStore value at `secretRef`; every change
// to that value writes a new ref, and the old ref is deleted once the change has committed.
// Nothing here logs or returns a URL or a secret.

/** A checked `WebhookSubscriptionInput`: null fields left out. */
export interface WebhookSubscriptionWrite {
  id?: string;
  name: string;
  events: WebhookEventType[];
  partnerIds?: string[];
  messageTypes?: string[];
  includeTest?: boolean;
  active?: boolean;
}

/** The subscription as the API shows it; `rotationEndsAt` only while the old secret signs. */
export function toWebhookRec(sub: WebhookSubscription, now: Date): WebhookSubscriptionRec {
  const ends = sub.rotationEndsAt;
  return {
    id: sub.id,
    name: sub.name,
    events: sub.events,
    partnerIds: sub.partnerIds ?? null,
    messageTypes: sub.messageTypes ?? null,
    includeTest: sub.includeTest,
    active: sub.active,
    urlSet: sub.urlSet,
    rotationEndsAt: ends !== undefined && Date.parse(ends) > now.getTime() ? ends : null,
  };
}

/** REQ-SEC-005, Q-962: 32 random bytes, base64url without padding (43 characters). */
export const newSigningSecret = (): string => randomBytes(32).toString('base64url');

/** The SecretStore ref `webhook/<tenant>/<id>`; `tenant` is lower case. */
export const webhookSecretRef = (tenant: string, id: string): string => `webhook/${tenant}/${id}`;

const ROTATION_MS = WEBHOOK_LIMITS.rotationHours * 60 * 60 * 1000;

const inWindow = (ends: string | undefined, now: Date): ends is string =>
  ends !== undefined && Date.parse(ends) > now.getTime();

/** The value without a previous secret whose window has ended. */
function pruned(value: WebhookSecretValue, now: Date): WebhookSecretValue {
  const { previousSecret, previousSecretEndsAt, ...rest } = value;
  return previousSecret !== undefined && inWindow(previousSecretEndsAt, now)
    ? { ...rest, previousSecret, previousSecretEndsAt }
    : rest;
}

/**
 * Q-962 rotation: `fresh` becomes the signing secret. The secret it replaces keeps signing for
 * 24 hours; a rotation inside that window replaces only the newest secret and keeps the oldest
 * one until its end. The first secret replaces none, so no window starts.
 */
export function rotateSecretValue(
  stored: WebhookSecretValue,
  fresh: string,
  now: Date,
): { value: WebhookSecretValue; rotationEndsAt?: string } {
  const { secret, previousSecret, previousSecretEndsAt, ...rest } = stored;
  if (secret === undefined) return { value: { ...rest, secret: fresh } };
  if (previousSecret !== undefined && inWindow(previousSecretEndsAt, now)) {
    return {
      value: { ...rest, secret: fresh, previousSecret, previousSecretEndsAt },
      rotationEndsAt: previousSecretEndsAt,
    };
  }
  const ends = new Date(now.getTime() + ROTATION_MS).toISOString();
  return {
    value: { ...rest, secret: fresh, previousSecret: secret, previousSecretEndsAt: ends },
    rotationEndsAt: ends,
  };
}

/** The value at `ref`; empty when nothing is stored yet. A malformed value is INTERNAL. */
export async function readSecretValue(
  secrets: { get(ref: string): Promise<Record<string, string>> },
  ref: string,
): Promise<WebhookSecretValue> {
  let raw: Record<string, string>;
  try {
    raw = await secrets.get(ref);
  } catch (error) {
    if (isSpurError(error) && error.code === 'NOT_FOUND') return {};
    throw error;
  }
  const parsed = webhookSecretValueSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SpurError('INTERNAL', 'Stored webhook secret value is malformed', {
      details: { ref },
    });
  }
  return parsed.data;
}

/** The error code of a failed delete, for the log line; never its message (REQ-SEC-003). */
function failureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'UNKNOWN';
}

/**
 * CR-088: deletes a subscription's secret ref after the change committed. Only a well-formed ref
 * in the tenant's own `webhook/<tenant>/` namespace is deleted. A failed delete never fails the
 * change: it writes one log line with the ref and an error code.
 */
export async function deleteWebhookSecret(
  secrets: { delete(ref: string): Promise<void> },
  tenant: string,
  ref: string,
  logger: BaseLogger,
): Promise<'deleted' | 'skipped' | 'failed'> {
  if (!ref.startsWith(`webhook/${tenant}/`) || !WEBHOOK_SECRET_REF.test(ref)) {
    logger.warn('webhook.secret_ref_foreign', { tenantId: tenant, ref });
    return 'skipped';
  }
  try {
    await secrets.delete(ref);
    return 'deleted';
  } catch (error) {
    logger.error('webhook.secret_delete_failed', {
      tenantId: tenant,
      ref,
      errorCode: failureCode(error),
    });
    return 'failed';
  }
}

/** One audit entry per change, with refs and flags only (REQ-SEC-003, REQ-SEC-008). */
export function webhookAudit(
  action: string,
  id: string,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): AuditEntry {
  return { action, entityType: 'webhook_subscription', entityId: id, before, after };
}

const noSuch = (field: string[]): UserErrorShape => ({
  field,
  code: 'NOT_FOUND',
  message: 'No such webhook subscription',
});

/** Errors for partner ids the tenant does not have (REQ-SEC-001). */
export function unknownPartners(
  partnerIds: readonly string[] | undefined,
  known: ReadonlySet<string>,
): UserErrorShape[] {
  return (partnerIds ?? []).flatMap((id, i) =>
    known.has(id)
      ? []
      : [
          {
            field: ['input', 'partnerIds', String(i)],
            code: 'NOT_FOUND',
            message: 'No such partner',
          },
        ],
  );
}

/** A planned change: the new list, its audit entry, and the secret value to write or drop. */
export interface WebhookPlan {
  list: WebhookSubscription[];
  subscription: WebhookSubscription;
  audit: AuditEntry;
  put?: { ref: string; value: Record<string, string> };
  drop?: string;
  secret?: string;
}

/** `upsertWebhookSubscription`: a new subscription gets an id and a ref with nothing stored. */
export function planUpsert(
  stored: readonly WebhookSubscription[],
  write: WebhookSubscriptionWrite,
  fresh: () => { id: string; secretRef: string },
): SourceResult<WebhookPlan> {
  const before = write.id === undefined ? null : (stored.find((s) => s.id === write.id) ?? null);
  if (write.id !== undefined && before === null) return { errors: [noSuch(['input', 'id'])] };
  if (before === null && stored.length >= WEBHOOK_LIMITS.subscriptions) {
    return {
      errors: [
        {
          field: ['input'],
          code: 'CONFIG_INVALID',
          message: `A tenant has at most ${WEBHOOK_LIMITS.subscriptions} webhook subscriptions`,
        },
      ],
    };
  }
  const base = before ?? { ...fresh(), includeTest: false, active: true, urlSet: false };
  // A new subscription's ref holds an empty value at once, so a ref that is missing later is one
  // a change deleted (WP-813 deliverable 9), not one with nothing stored yet. Q-1005
  const put = before === null ? { put: { ref: base.secretRef, value: {} } } : {};
  const checked = validate(
    webhookSubscriptionSchema,
    {
      id: base.id,
      name: write.name,
      events: write.events,
      ...(write.partnerIds === undefined ? {} : { partnerIds: write.partnerIds }),
      ...(write.messageTypes === undefined ? {} : { messageTypes: write.messageTypes }),
      includeTest: write.includeTest ?? base.includeTest,
      active: write.active ?? base.active,
      secretRef: base.secretRef,
      urlSet: base.urlSet,
      ...('rotationEndsAt' in base && base.rotationEndsAt !== undefined
        ? { rotationEndsAt: base.rotationEndsAt }
        : {}),
    },
    ['input'],
  );
  if (!checked.ok) return { errors: checked.errors };
  const sub = checked.value;
  return {
    ok: {
      list: before === null ? [...stored, sub] : stored.map((s) => (s.id === sub.id ? sub : s)),
      subscription: sub,
      audit: webhookAudit('upsertWebhookSubscription', sub.id, before, sub),
      ...put,
    },
  };
}

/** A change to the secret value of subscription `id`, written to `newRef`. */
async function planSecretChange(
  stored: readonly WebhookSubscription[],
  id: string,
  newRef: string,
  read: (ref: string) => Promise<WebhookSecretValue>,
  change: (
    value: WebhookSecretValue,
    sub: WebhookSubscription,
  ) => { value: WebhookSecretValue; sub: WebhookSubscription; action: string; secret?: string },
): Promise<SourceResult<WebhookPlan>> {
  const before = stored.find((s) => s.id === id);
  if (before === undefined) return { errors: [noSuch(['id'])] };
  const next = change(await read(before.secretRef), before);
  const sub = { ...next.sub, secretRef: newRef };
  const image = (s: WebhookSubscription) => ({
    secretRef: s.secretRef,
    urlSet: s.urlSet,
    rotationEndsAt: s.rotationEndsAt ?? null,
  });
  return {
    ok: {
      list: stored.map((s) => (s.id === id ? sub : s)),
      subscription: sub,
      audit: webhookAudit(next.action, id, image(before), image(sub)),
      put: { ref: newRef, value: next.value as Record<string, string> },
      drop: before.secretRef,
      ...(next.secret === undefined ? {} : { secret: next.secret }),
    },
  };
}

/** `setWebhookUrl`: the URL replaces the stored one; the secrets are kept. */
export function planSetUrl(
  stored: readonly WebhookSubscription[],
  id: string,
  url: string,
  newRef: string,
  read: (ref: string) => Promise<WebhookSecretValue>,
  now: Date,
): Promise<SourceResult<WebhookPlan>> {
  return planSecretChange(stored, id, newRef, read, (value, sub) => ({
    value: { ...pruned(value, now), url },
    sub: { ...sub, urlSet: true },
    action: 'setWebhookUrl',
  }));
}

/** `rotateWebhookSecret`: a new signing secret, returned once in the plan. */
export function planRotate(
  stored: readonly WebhookSubscription[],
  id: string,
  newRef: string,
  read: (ref: string) => Promise<WebhookSecretValue>,
  now: Date,
): Promise<SourceResult<WebhookPlan>> {
  return planSecretChange(stored, id, newRef, read, (value, sub) => {
    const secret = newSigningSecret();
    const rotated = rotateSecretValue(value, secret, now);
    const { rotationEndsAt: _, ...rest } = sub;
    return {
      value: rotated.value,
      sub:
        rotated.rotationEndsAt === undefined
          ? rest
          : { ...rest, rotationEndsAt: rotated.rotationEndsAt },
      action: 'rotateWebhookSecret',
      secret,
    };
  });
}

/** `deleteWebhookSubscription`: the subscription goes, and its ref is dropped after commit. */
export function planDelete(
  stored: readonly WebhookSubscription[],
  id: string,
): SourceResult<WebhookPlan> {
  const before = stored.find((s) => s.id === id);
  if (before === undefined) return { errors: [noSuch(['id'])] };
  return {
    ok: {
      list: stored.filter((s) => s.id !== id),
      subscription: before,
      audit: webhookAudit('deleteWebhookSubscription', id, before, null),
      drop: before.secretRef,
    },
  };
}

/** The state entry read the delivery log needs: the TrackingStore port's `getState`. */
export interface WebhookStateReader {
  getState(tenantId: string, namespace: string, key: string): Promise<{ value: unknown } | null>;
}

/** One page of the delivery log, newest first; `endCursor` is the next attempt number to read. */
export interface WebhookDeliveryPage {
  items: WebhookDelivery[];
  endCursor: string | null;
  hasNextPage: boolean;
}

/** Expired attempts in a row after which the older ones are taken as expired too. */
const LOG_MISSES = 20;

/**
 * Reads a subscription's delivery log newest first (CR-092 section 4): from the latest attempt
 * number in `seq`, or from `after`, down to 1. Entries that expired or were never written are
 * skipped; a run of them ends the log. Q-1005
 */
export async function readWebhookDeliveries(
  state: WebhookStateReader,
  tenantId: string,
  subscriptionId: string,
  after: string | null,
  limit: number,
): Promise<WebhookDeliveryPage> {
  const namespace = webhookLogNamespace(subscriptionId);
  const seq = await state.getState(tenantId, namespace, WEBHOOK_DELIVERY_LOG.seqKey);
  const latest = typeof seq?.value === 'number' && Number.isSafeInteger(seq.value) ? seq.value : 0;
  // A cursor is clamped to the latest attempt, so a forged one reads nothing that is not there.
  let next = latest;
  if (after !== null) next = /^[0-9]{1,15}$/.test(after) ? Math.min(Number(after), latest) : 0;
  const items: WebhookDelivery[] = [];
  let misses = 0;
  while (next >= 1 && items.length < limit && misses < LOG_MISSES) {
    // At most LOG_MISSES reads at a time, so a run of expired entries costs a bounded number.
    const size = Math.min(limit - items.length, next, LOG_MISSES - misses);
    const numbers = Array.from({ length: size }, (_, i) => next - i);
    const entries = await Promise.all(
      numbers.map((n) => state.getState(tenantId, namespace, webhookLogKey(n))),
    );
    for (const entry of entries) {
      next -= 1;
      const parsed = webhookDeliverySchema.safeParse(entry?.value);
      misses = parsed.success ? 0 : misses + 1;
      if (parsed.success) items.push(parsed.data);
      if (misses >= LOG_MISSES) break;
    }
  }
  const hasNextPage = next >= 1 && misses < LOG_MISSES;
  return { items, endCursor: hasNextPage ? String(next) : null, hasNextPage };
}

/**
 * `sendTestWebhook`: one synthetic event, marked test, of the subscription's first event type,
 * for an artifact that does not exist (WP-813 deliverable 3).
 */
export function testWebhookJob(
  tenantId: string,
  sub: WebhookSubscription,
  clock: ClockLike,
): WebhookJob {
  const at = clock.now().toISOString();
  const artifactId = newId(clock);
  const type = sub.events[0] ?? 'received';
  return {
    type: 'webhook',
    tenantId,
    subscriptionId: sub.id,
    attempt: 0,
    firstAttemptAt: at,
    events: [
      {
        id: webhookEventId(artifactId, type, 0),
        type,
        at,
        artifactId,
        kind: 'document',
        direction: 'in',
        stage: 'received',
        status: 'ok',
        ackState: 'none',
        test: true,
      },
    ],
  };
}
