import { destinationRefusalOf, type WebhookClient, webhookSignedHeaders } from '@spur/channels';
import {
  type ErrorCode,
  isSpurError,
  WEBHOOK_DELIVERY_LOG,
  WEBHOOK_RETRY,
  type WebhookDelivery,
  type WebhookJob,
  webhookAttemptId,
  webhookDeliveryId,
  webhookJobSchema,
  webhookLogKey,
  webhookLogNamespace,
  webhookRetryDelaySeconds,
  webhookSecretValueSchema,
} from '@spur/domain';
import type { LogSink } from '@spur/engine';
import type {
  Clock,
  ConfigSnapshots,
  JobHandler,
  JobQueue,
  SecretStore,
  TrackingStore,
} from '@spur/ports';

/** REQ-SEC-017: a receiver gets 5 seconds to answer. */
export const WEBHOOK_TIMEOUT_MS = 5_000;

const WINDOW_MS = WEBHOOK_RETRY.windowHours * 60 * 60 * 1000;

export interface WebhookDeps {
  snapshots: Pick<ConfigSnapshots, 'current'>;
  secrets: Pick<SecretStore, 'get'>;
  /** The delivery log's state entries (CR-092 section 4). */
  tracking: Pick<TrackingStore, 'incrementState' | 'putState'>;
  /** Retries go back to the `webhook` queue with a delay. */
  queue: Pick<JobQueue, 'send'>;
  clock: Clock;
  /** Built over the destination policy (REQ-SEC-012): no redirects, answers capped at 4 KiB. */
  client: Pick<WebhookClient, 'postSigned'>;
  log: LogSink;
}

/** Where a job goes: a URL and its signing secrets, a drop, or a retry with an error code. */
type Target = { url: string; secrets: string[] } | { drop: string } | { retry: ErrorCode };

const isNotFound = (error: unknown) => isSpurError(error) && error.code === 'NOT_FOUND';

/**
 * The `webhook` queue's handler (WP-813, CR-092, Q-961, Q-962). Each job is one subscription's
 * events: the subscription comes from the tenant's current snapshot, its URL and secrets from the
 * SecretStore value at its ref, and the batch is POSTed once, signed, through the destination
 * policy. A 2xx is `delivered`; a refused destination is `refused` and never retried; anything
 * else is retried by sending the job again with `attempt + 1` and a delay, until 24 hours after
 * the first attempt, when it is `failed`. Every attempt is one delivery log entry. A job the
 * handler cannot deliver at all (subscription gone or inactive, no URL or no secret stored) is
 * dropped with a log line. Log lines carry ids, counts, codes and reasons: never a URL, a secret,
 * an event or a response body (REQ-CON-008).
 */
export function createWebhookHandler(deps: WebhookDeps): JobHandler {
  const { log } = deps;

  async function target(job: WebhookJob): Promise<Target> {
    let webhooks: readonly { id: string; secretRef: string }[];
    try {
      webhooks = (await deps.snapshots.current(job.tenantId)).webhooks;
    } catch (error) {
      if (isNotFound(error)) return { drop: 'subscription-gone' };
      throw error;
    }
    // The snapshot holds active subscriptions only, so an inactive one is not found either.
    const sub = webhooks.find((w) => w.id === job.subscriptionId);
    if (sub === undefined) return { drop: 'subscription-gone' };
    let raw: Record<string, string>;
    try {
      raw = await deps.secrets.get(sub.secretRef);
    } catch (error) {
      // WP-813 deliverable 9: a ref that is gone belongs to a snapshot that a newer change has
      // replaced (or whose publish failed); the retry reads the next snapshot. Q-1005
      if (isNotFound(error)) return { retry: 'NOT_FOUND' };
      throw error;
    }
    const value = webhookSecretValueSchema.safeParse(raw);
    if (!value.success) return { drop: 'secret-malformed' };
    const { url, secret, previousSecret, previousSecretEndsAt } = value.data;
    if (url === undefined || url === '') return { drop: 'no-url' };
    // REQ-SEC-017: every request is signed, so a URL without a secret is not deliverable yet.
    if (secret === undefined || secret === '') return { drop: 'no-secret' };
    // Deliverable 7: the previous secret signs only while its window is open.
    const open =
      previousSecret !== undefined &&
      previousSecretEndsAt !== undefined &&
      Date.parse(previousSecretEndsAt) > deps.clock.now().getTime();
    return { url, secrets: open ? [secret, previousSecret] : [secret] };
  }

  /** One delivery log entry; a failed write is logged and never fails the delivery. */
  async function record(job: WebhookJob, entry: WebhookDelivery): Promise<void> {
    const namespace = webhookLogNamespace(job.subscriptionId);
    const ttlSeconds = WEBHOOK_DELIVERY_LOG.ttlSeconds;
    try {
      const seq = await deps.tracking.incrementState(
        job.tenantId,
        namespace,
        WEBHOOK_DELIVERY_LOG.seqKey,
        { by: 1, ttlSeconds },
      );
      if (!seq.incremented) return;
      await deps.tracking.putState(
        job.tenantId,
        { namespace, key: webhookLogKey(seq.value), value: entry, ttlSeconds },
        null,
      );
    } catch (error) {
      log.error('webhook.log_failed', {
        tenantId: job.tenantId,
        subscriptionId: job.subscriptionId,
        errorCode: isSpurError(error) ? error.code : 'UNKNOWN',
      });
    }
  }

  async function deliver(job: WebhookJob): Promise<void> {
    const ids = {
      queue: 'webhook',
      tenantId: job.tenantId,
      subscriptionId: job.subscriptionId,
      attempt: job.attempt,
      events: job.events.length,
    };
    const found = await target(job);
    if ('drop' in found) {
      log.warn('webhook.dropped', { ...ids, reason: found.drop });
      return;
    }
    const now = deps.clock.now();
    const deliveryId = webhookDeliveryId(job);
    let status: number | null = null;
    let error: ErrorCode | null = null;
    let outcome: WebhookDelivery['outcome'] | undefined;
    let reason: string | undefined;
    if ('retry' in found) {
      error = found.retry;
    } else {
      const body = JSON.stringify({ version: 1, events: job.events });
      const timestamp = Math.floor(now.getTime() / 1000);
      const headers = webhookSignedHeaders(deliveryId, timestamp, body, found.secrets);
      try {
        ({ status } = await deps.client.postSigned(found.url, body, headers, WEBHOOK_TIMEOUT_MS));
        if (status >= 200 && status <= 299) outcome = 'delivered';
        else error = 'CHANNEL_REJECTED';
      } catch (failure) {
        if (!isSpurError(failure)) throw failure;
        error = failure.code;
        // REQ-SEC-012: refused at connect, or a scheme the policy does not allow.
        reason = destinationRefusalOf(failure)?.reason;
        if (reason !== undefined || failure.code === 'CONFIG_INVALID') outcome = 'refused';
      }
    }
    outcome ??= now.getTime() - Date.parse(job.firstAttemptAt) >= WINDOW_MS ? 'failed' : 'retrying';
    let delaySeconds: number | undefined;
    if (outcome === 'retrying') {
      delaySeconds = webhookRetryDelaySeconds(job.attempt);
      // Sent before the log entry: if the send fails, the message fails and comes back.
      await deps.queue.send('webhook', [{ ...job, attempt: job.attempt + 1 }], { delaySeconds });
    }
    await record(job, {
      id: webhookAttemptId(deliveryId, job.attempt),
      at: now.toISOString(),
      attempt: job.attempt,
      events: job.events.length,
      status,
      outcome,
      error,
    });
    const line = {
      ...ids,
      status,
      ...(error === null ? {} : { errorCode: error }),
      ...(reason === undefined ? {} : { reason }),
      ...(delaySeconds === undefined ? {} : { delaySeconds }),
    };
    if (outcome === 'delivered') log.info('webhook.delivered', line);
    else if (outcome === 'retrying') log.warn('webhook.retrying', line);
    else log.error(`webhook.${outcome}`, line);
  }

  return async (batch) => {
    const failed: string[] = [];
    await Promise.all(
      batch.map(async ({ messageId, job }) => {
        const parsed = webhookJobSchema.safeParse(job);
        if (!parsed.success) {
          // Issue codes and schema paths only: values come from the message.
          const issues = parsed.error.issues.map((i) => ({ code: i.code, path: i.path.join('.') }));
          log.error('job.invalid', { queue: 'webhook', messageId, issues });
          return;
        }
        try {
          await deliver(parsed.data);
        } catch (error) {
          log.error('webhook.job_failed', {
            queue: 'webhook',
            messageId,
            tenantId: parsed.data.tenantId,
            subscriptionId: parsed.data.subscriptionId,
            errorCode: isSpurError(error) ? error.code : 'UNKNOWN',
          });
          failed.push(messageId);
        }
      }),
    );
    return failed;
  };
}
