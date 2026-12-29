import {
  isSpurError,
  jsonBytes,
  WEBHOOK_JOB_LIMITS,
  type WebhookEvent,
  type WebhookEventType,
  type WebhookJob,
  webhookEventId,
  webhookEventSchema,
} from '@spur/domain';
import type {
  Artifact,
  Clock,
  CompiledConfig,
  CompiledWebhook,
  ConfigSnapshots,
  JobQueue,
} from '@spur/ports';
import { errorIdentity, isIndexable, type TrackingChangeRecord } from '@spur/search';
import { decodeArtifact, parseItemKey } from '@spur/tracking';

// Event webhooks (REQ-API-016, CR-092 section 4, Q-961): the indexer derives the five document
// events from the tracking changes it already reads, matches them against the snapshot's
// subscriptions and sends one `webhook` job per subscription per stream batch, split at 200
// events or 200 KB, never one message per document (section 8, REQ-ENG-009). Delivery is WP-813.

/** One derived event, before the snapshot gives it partner codes. */
export interface DerivedEvent {
  type: WebhookEventType;
  artifact: Artifact;
}

export interface WebhookDeps {
  config: Pick<ConfigSnapshots, 'current'>;
  queue: Pick<JobQueue, 'send'>;
  clock: Clock;
  metrics: { emit(name: 'WebhookEnqueueFailed' | 'WebhookEventsDropped', value: number): void };
  logger: {
    warn(message: string, data?: Record<string, unknown>): void;
    error(message: string, data?: Record<string, unknown>): void;
  };
}

/**
 * Sends the webhook jobs of a batch of changes and resolves to the changes whose jobs could not be
 * sent, so the stream delivers them again. It never rejects.
 */
export type WebhookEmitter = <R extends TrackingChangeRecord>(
  records: readonly R[],
) => Promise<R[]>;

const ACK_RESULTS: ReadonlySet<string> = new Set(['accepted', 'partial', 'rejected']);

function decoded(image: TrackingChangeRecord['newImage']): Artifact | undefined {
  if (image === undefined) return undefined;
  try {
    return decodeArtifact(image);
  } catch {
    // The indexer reports unreadable images; webhooks only skip them.
    return undefined;
  }
}

/**
 * The key's ids when a change's image names another tenant or artifact than its key, which the
 * indexer refuses too (`toDoc`); undefined when they agree or there is nothing to compare.
 */
export function keyMismatch(
  record: TrackingChangeRecord,
): { tenantId: string; artifactId: string } | undefined {
  if (!isIndexable(record)) return undefined;
  const artifact = decoded(record.newImage);
  if (artifact === undefined) return undefined;
  const key = parseItemKey(record.keys);
  if (key.type !== 'artifact') return undefined;
  const same = key.tenantId === artifact.tenantId && key.artifactId === artifact.id;
  return same ? undefined : { tenantId: key.tenantId, artifactId: key.artifactId };
}

/** The events of one change, each produced exactly for its transition (CR-092 section 4). */
export function webhookEventsOf(record: TrackingChangeRecord): DerivedEvent[] {
  if (!isIndexable(record) || keyMismatch(record) !== undefined) return [];
  const artifact = decoded(record.newImage);
  if (artifact === undefined) return [];
  const before = decoded(record.oldImage);
  const types: WebhookEventType[] = [];
  const { kind, direction } = artifact;
  if (before === undefined && kind === 'file' && direction === 'in') types.push('received');
  if (kind === 'document' && artifact.stage === 'translated' && before?.stage !== 'translated') {
    types.push('translated');
  }
  if (kind === 'file' && direction === 'out' && artifact.stage === 'sent') {
    if (before?.stage !== 'sent') types.push('sent');
  }
  if (ACK_RESULTS.has(artifact.ackState) && before?.ackState !== artifact.ackState) {
    types.push('acknowledged');
  }
  if (artifact.status === 'error' && before?.status !== 'error') types.push('failed');
  return types.map((type) => ({ type, artifact }));
}

/** Event type, partner, message type and test flag must all match (Q-961). */
export function subscriptionMatches(sub: CompiledWebhook, { type, artifact }: DerivedEvent) {
  if (!sub.events.includes(type)) return false;
  if (artifact.test && !sub.includeTest) return false;
  if (sub.partnerIds !== undefined) {
    const partners = [artifact.fromPartnerId, artifact.toPartnerId];
    if (!partners.some((p) => p !== undefined && sub.partnerIds?.includes(p))) return false;
  }
  if (sub.messageTypes !== undefined) {
    if (artifact.messageType === undefined) return false;
    if (!sub.messageTypes.includes(artifact.messageType)) return false;
  }
  return true;
}

/**
 * The event as a receiver sees it: ids and metadata only (REQ-API-016). Partner ids become the
 * snapshot's partner codes; an id the snapshot does not know is left out.
 */
export function toWebhookEvent(
  { type, artifact }: DerivedEvent,
  partnerCodes: ReadonlyMap<string, string>,
): WebhookEvent {
  const code = (id: string | undefined) => (id === undefined ? undefined : partnerCodes.get(id));
  const optional = {
    fromPartner: code(artifact.fromPartnerId),
    toPartner: code(artifact.toPartnerId),
    messageType: artifact.messageType,
    businessRef: artifact.businessRef,
    controlRef: artifact.controlRef,
    errorCode: artifact.error?.code,
  };
  // An empty value says nothing; the schema wants at least one character.
  const present = Object.entries(optional).filter(([, v]) => v !== undefined && v !== '');
  return {
    id: webhookEventId(artifact.id, type, artifact.version),
    type,
    at: artifact.updatedAt,
    artifactId: artifact.id,
    kind: artifact.kind,
    direction: artifact.direction,
    stage: artifact.stage,
    status: artifact.status,
    ackState: artifact.ackState,
    test: artifact.test,
    ...Object.fromEntries(present),
  };
}

/**
 * Splits one subscription's events into jobs of at most 200 events and 200 KB (CR-092 section 2);
 * `shellBytes` is the size of the job without its events.
 */
export function batchEvents(events: readonly WebhookEvent[], shellBytes: number): WebhookEvent[][] {
  const room = WEBHOOK_JOB_LIMITS.bytes - shellBytes;
  const batches: WebhookEvent[][] = [];
  let current: WebhookEvent[] = [];
  let bytes = 0;
  for (const event of events) {
    const size = jsonBytes(event);
    // Each event after the first adds a comma.
    const full = current.length === WEBHOOK_JOB_LIMITS.events || bytes + 1 + size > room;
    if (current.length > 0 && full) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    bytes += (current.length === 0 ? 0 : 1) + size;
    current.push(event);
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

interface Pending<R> {
  event: DerivedEvent;
  record: R;
}

interface Ready<R> extends Pending<R> {
  webhook: WebhookEvent;
}

/**
 * The webhook step the Streams handler runs after indexing (CR-092, Q-961). A snapshot that cannot
 * be read or a send that fails is logged and counted (`WebhookEnqueueFailed`), and its changes
 * are reported back for the stream to retry; it never fails or delays the index write. A change
 * whose image disagrees with its key, or an event outside the schema's bounds, can never succeed,
 * so it is dropped, logged with ids only and counted (`WebhookEventsDropped`), never retried.
 */
export function createWebhookEmitter(deps: WebhookDeps): WebhookEmitter {
  const failed = <R>(records: Set<R>, pending: readonly Pending<R>[]) => {
    for (const p of pending) records.add(p.record);
  };

  async function configOf(tenantId: string): Promise<CompiledConfig | undefined> {
    try {
      const config = await deps.config.current(tenantId);
      return config.tenantId === tenantId ? config : undefined;
    } catch (error) {
      if (isSpurError(error) && error.code === 'NOT_FOUND') return undefined;
      throw error;
    }
  }

  /** The event, or undefined when it breaks the schema: logged with ids and paths only. */
  function checked<R>(tenantId: string, p: Pending<R>, codes: ReadonlyMap<string, string>) {
    const webhook = toWebhookEvent(p.event, codes);
    const parsed = webhookEventSchema.safeParse(webhook);
    if (parsed.success) return { ...p, webhook };
    deps.logger.warn('webhook.event_dropped', {
      tenantId,
      artifactId: webhook.artifactId,
      eventId: webhook.id,
      type: webhook.type,
      code: 'FIELD_INVALID',
      paths: [...new Set(parsed.error.issues.map((i) => i.path.join('.')))],
    });
    return undefined;
  }

  async function emitTenant<R>(
    tenantId: string,
    pending: Pending<R>[],
    retry: Set<R>,
    drop: (n: number) => void,
  ): Promise<void> {
    let config: CompiledConfig | undefined;
    try {
      config = await configOf(tenantId);
    } catch (error) {
      deps.logger.error('webhook.config_failed', { tenantId, code: errorIdentity(error).code });
      deps.metrics.emit('WebhookEnqueueFailed', 1);
      failed(retry, pending);
      return;
    }
    // CR-092 compatibility: a snapshot published before the change has no subscriptions.
    const subscriptions = config?.webhooks ?? [];
    if (subscriptions.length === 0) return;
    const partnerCodes = new Map(config?.partners.map((p) => [p.id, p.code]));
    // Each event is checked once, before batching, so one bad event never fails a job (WP-812).
    const ready = pending
      .map((p) => checked(tenantId, p, partnerCodes))
      .filter((p): p is Ready<R> => p !== undefined);
    drop(pending.length - ready.length);
    const firstAttemptAt = deps.clock.now().toISOString();
    await Promise.all(
      subscriptions.map(async (sub) => {
        const own = ready.filter((p) => subscriptionMatches(sub, p.event));
        if (own.length === 0) return;
        const shell: Omit<WebhookJob, 'events'> = {
          type: 'webhook',
          tenantId,
          subscriptionId: sub.id,
          attempt: 0,
          firstAttemptAt,
        };
        const events = own.map((p) => p.webhook);
        const jobs = batchEvents(events, jsonBytes({ ...shell, events: [] })).map(
          (batch): WebhookJob => ({ ...shell, events: batch }),
        );
        try {
          await deps.queue.send('webhook', jobs);
        } catch (error) {
          // REQ-CON-008: ids and the error code only, never an event, URL or secret.
          deps.logger.warn('webhook.enqueue_failed', {
            tenantId,
            subscriptionId: sub.id,
            jobs: jobs.length,
            code: errorIdentity(error).code,
          });
          deps.metrics.emit('WebhookEnqueueFailed', 1);
          failed(retry, own);
        }
      }),
    );
  }

  return async <R extends TrackingChangeRecord>(records: readonly R[]): Promise<R[]> => {
    const byTenant = new Map<string, Pending<R>[]>();
    let dropped = 0;
    const drop = (n: number) => {
      dropped += n;
    };
    for (const record of records) {
      const mismatch = keyMismatch(record);
      if (mismatch !== undefined) {
        // REQ-SEC-003: the key decides the tenant; an image naming another is never trusted.
        deps.logger.warn('webhook.record_mismatch', { ...mismatch, code: 'INTERNAL' });
        drop(1);
        continue;
      }
      for (const event of webhookEventsOf(record)) {
        const list = byTenant.get(event.artifact.tenantId) ?? [];
        list.push({ event, record });
        byTenant.set(event.artifact.tenantId, list);
      }
    }
    const retry = new Set<R>();
    await Promise.all(
      [...byTenant].map(([tenantId, pending]) =>
        emitTenant(tenantId, pending, retry, drop).catch((error: unknown) => {
          deps.logger.error('webhook.emit_failed', { tenantId, ...errorIdentity(error) });
          deps.metrics.emit('WebhookEnqueueFailed', 1);
          failed(retry, pending);
        }),
      ),
    );
    if (dropped > 0) deps.metrics.emit('WebhookEventsDropped', dropped);
    return records.filter((r) => retry.has(r));
  };
}
