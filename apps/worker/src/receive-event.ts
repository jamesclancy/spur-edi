import {
  AS2_CHANNEL_TYPE,
  AS2_MDN_RECEIVE_COMPLETED,
  AS2_MDN_RECEIVE_FAILED,
  AS2_PAYLOAD_RECEIVE_COMPLETED,
  AS2_PAYLOAD_SEND_FAILED,
  type ChannelLogger,
  handleAs2Event,
  idempotentArtifactId,
  objectKeyOf,
  type ParsedS3Object,
  parseAs2Event,
  parseInboxKey,
  type ReceiveSink,
  receiveAs2Event,
  receiveS3Object,
  type S3ChannelClient,
  SES_IN_CHANNEL_TYPE,
} from '@spur/channels';
import { isSpurError, SpurError } from '@spur/domain';
import type { LogSink } from '@spur/engine';
import type { Clock, CompiledChannel, TrackingStore } from '@spur/ports';
import { z } from 'zod';

// WP-602c deliverable 1, Q-691: the `job-ingest` function receives pushed files and records AS2
// MDN events. EventBridge invokes it asynchronously with one event per invocation: S3 `Object
// Created` events for `t/*/inbox/*` and the Transfer Family AS2 events. A failed receive throws,
// so Lambda's retries and the on-failure queue apply (NFR-08).

/** The MDN and send-failure detail types recorded on the outbound file (Q-053, Q-264). */
const MDN_DETAIL_TYPES: ReadonlySet<string> = new Set([
  AS2_MDN_RECEIVE_COMPLETED,
  AS2_MDN_RECEIVE_FAILED,
  AS2_PAYLOAD_SEND_FAILED,
]);

/**
 * Channel types whose inbox objects the S3 path leaves alone: `as2` files are received from
 * the payload event, which carries the AS2 ids (Q-134); `ses-in` objects are raw messages that
 * the channel's poll splits into attachments (SPEC-Q-765).
 */
const NOT_FROM_S3_EVENTS: ReadonlySet<string> = new Set([AS2_CHANNEL_TYPE, SES_IN_CHANNEL_TYPE]);

/** The EventBridge envelope; `detail` is checked by the path that handles the event. */
const envelopeSchema = z.object({
  id: z.string().min(1).max(256),
  source: z.string().min(1).max(256),
  'detail-type': z.string().min(1).max(256),
  detail: z.record(z.string(), z.unknown()),
});

/** The fields of an S3 `Object Created` event's `detail` the router reads. */
const s3DetailSchema = z.object({
  bucket: z.object({ name: z.string().min(3).max(63) }),
  object: z.object({
    key: z.string().min(1).max(4096),
    size: z.number().int().nonnegative().optional(),
  }),
});

export type ReceiveEventOutcome =
  | { outcome: 'received'; artifactId: string; duplicate: boolean }
  | { outcome: 'recorded' | 'duplicate' }
  | { outcome: 'ignored'; reason: string };

export interface ReceiveEventDeps {
  /** The tenant's compiled config; the channel named by the key comes from it. */
  snapshots: { load(tenantId: string): Promise<{ channels: readonly CompiledChannel[] }> };
  /** Receives each file under its event run (`RunFunctions.eventSink`). */
  sink: ReceiveSink;
  /**
   * The payload bucket client on the function's own role (Q-704): never a tenant's channel
   * settings. `inboxReader` limits it to inbox objects.
   */
  inbox: S3ChannelClient;
  /** The payload bucket: events for any other bucket are dropped. */
  bucket: string;
  tracking: Pick<TrackingStore, 'getArtifact' | 'appendEvents' | 'listEvents'>;
  clock: Clock;
  log: LogSink;
}

const INBOX_PREFIX = /^t\/[^/]+\/inbox\/[^/]+\/[^/]+$/;

/**
 * A client that reads only inbox objects of the payload bucket and does nothing else, so a bug
 * in the receive path cannot use the role beyond the inbox (Q-704, REQ-SEC-011).
 */
export function inboxReader(client: S3ChannelClient, bucket: string): S3ChannelClient {
  const refuse = (): never => {
    throw new SpurError('CONFIG_INVALID', 'The inbox client only reads inbox objects');
  };
  return {
    get(b, key) {
      if (b !== bucket || !INBOX_PREFIX.test(key)) return refuse();
      return client.get(b, key);
    },
    list: refuse,
    put: refuse,
    copy: refuse,
    delete: refuse,
    head: refuse,
    headBucket: refuse,
  };
}

/** The run id of one event: the same for every retry of it, so a repeat goes on in its run. */
const runIdOf = (channelId: string, eventId: string): string =>
  idempotentArtifactId(channelId, `event|${eventId}`);

async function inboundChannel(
  deps: ReceiveEventDeps,
  object: ParsedS3Object,
): Promise<CompiledChannel> {
  const { channels } = await deps.snapshots.load(object.tenantId);
  const channel = channels.find((c) => c.id === object.channelId && c.direction === 'in');
  if (channel === undefined) {
    throw new SpurError('NOT_FOUND', 'The inbox object names no active inbound channel', {
      details: { channelId: object.channelId },
    });
  }
  return channel;
}

/** The inbox object of a key, or undefined for a key outside the inbox layout. */
function inboxObject(bucket: string, key: string, size?: number): ParsedS3Object | undefined {
  try {
    return parseInboxKey(bucket, key, size);
  } catch (error) {
    if (isSpurError(error) && error.code === 'CONFIG_INVALID') return undefined;
    throw error;
  }
}

/** The handler of the `job-ingest` function (WP-602c deliverable 1). */
export function createReceiveEventHandler(
  deps: ReceiveEventDeps,
): (event: unknown) => Promise<ReceiveEventOutcome> {
  const client = inboxReader(deps.inbox, deps.bucket);
  const logger: ChannelLogger = deps.log;
  // Names and ids only: keys and file names can carry partner data, and are never logged.
  const ignore = (reason: string, data: Record<string, unknown> = {}): ReceiveEventOutcome => {
    deps.log.info('receive_event.ignored', { reason, ...data });
    return { outcome: 'ignored', reason };
  };

  const s3ObjectCreated = async (id: string, detail: unknown): Promise<ReceiveEventOutcome> => {
    const parsed = s3DetailSchema.safeParse(detail);
    if (!parsed.success) {
      throw new SpurError('CONFIG_INVALID', 'Malformed S3 Object Created event', {
        details: { paths: parsed.error.issues.map((i) => i.path.join('.')) },
      });
    }
    const { bucket, object: created } = parsed.data;
    if (bucket.name !== deps.bucket) return ignore('bucket');
    // SPEC-Q-769: the key is used as given, not URL-decoded.
    const object = inboxObject(bucket.name, created.key, created.size);
    if (object === undefined) return ignore('key');
    const channel = await inboundChannel(deps, object);
    const ids = { tenantId: object.tenantId, channelId: channel.id };
    if (NOT_FROM_S3_EVENTS.has(channel.type)) return ignore('channel-type', ids);
    const result = await receiveS3Object(object, {
      client,
      sink: deps.sink,
      channel,
      runId: runIdOf(channel.id, id),
    });
    deps.log.info('receive_event.received', { ...ids, artifactId: result.artifactId });
    return { outcome: 'received', ...result };
  };

  const as2Payload = async (id: string, event: unknown): Promise<ReceiveEventOutcome> => {
    const parsed = parseAs2Event(event);
    const bucket = parsed.detail['s3-attributes']['file-bucket'];
    if (parsed.detail['status-code'] === 'FAILED') return ignore('as2-failed');
    if (bucket !== deps.bucket) return ignore('bucket');
    const object = parseInboxKey(bucket, objectKeyOf(parsed.detail));
    const channel = await inboundChannel(deps, object);
    const result = await receiveAs2Event(event, {
      client,
      sink: deps.sink,
      channel,
      runId: runIdOf(channel.id, id),
    });
    if (result === undefined) return ignore('as2-detail');
    deps.log.info('receive_event.received', {
      tenantId: object.tenantId,
      channelId: channel.id,
      artifactId: result.artifactId,
    });
    return { outcome: 'received', ...result };
  };

  return async (event) => {
    const envelope = envelopeSchema.safeParse(event);
    if (!envelope.success) return ignore('shape');
    const { id, source, 'detail-type': detailType, detail } = envelope.data;
    if (source === 'aws.s3' && detailType === 'Object Created') return s3ObjectCreated(id, detail);
    if (source === 'aws.transfer' && detailType === AS2_PAYLOAD_RECEIVE_COMPLETED) {
      return as2Payload(id, event);
    }
    if (source === 'aws.transfer' && MDN_DETAIL_TYPES.has(detailType)) {
      const result = await handleAs2Event(event, {
        tracking: deps.tracking,
        clock: deps.clock,
        logger,
        bucket: deps.bucket,
      });
      if (result.outcome === 'recorded' || result.outcome === 'duplicate') {
        return { outcome: result.outcome };
      }
      return ignore(result.outcome === 'dropped' ? `mdn-${result.reason}` : 'mdn-ignored');
    }
    return ignore('unknown', { source, detailType });
  };
}
