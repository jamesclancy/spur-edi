import { SpurError } from '@spur/domain';
import { logPollRefusals } from '../destination/index.ts';
import { parseInboxKey, type ReceiveS3ObjectDeps, receiveS3Object } from '../s3/event.ts';
import type { ReceiveResult, ReceiveSink } from '../sink.ts';
import type { InboundChannelAdapter, IncomingFile } from '../types.ts';
import { AS2_PAYLOAD_RECEIVE_COMPLETED, objectKeyOf, parseAs2Event } from './mdn.ts';
import {
  AS2_CHANNEL_TYPE,
  AS2_SECRET_FIELDS,
  type As2InboundSettings,
  as2InboundSettingsSchema,
} from './settings.ts';

// Inbound `as2` (section 11, REQ-CH-010): the Transfer Family agreement writes each received
// payload into the channel's inbox prefix (section 7 `t/<tenantId>/inbox/<channelId>/`), and it is
// received like any other pushed file through the WP-402 path. The AS2 ids travel in
// `IncomingFile.meta`. SPEC-Q-134: the trigger in AWS is the `AS2 Payload Receive Completed`
// event, which carries the AS2 ids an S3 notification lacks.

/** `IncomingFile.meta` keys the `as2` channel adds. */
export const AS2_META = {
  from: 'as2From',
  to: 'as2To',
  messageId: 'as2MessageId',
} as const;

export interface As2Metadata {
  as2From?: string;
  as2To?: string;
  as2MessageId?: string;
}

const metaRecord = (meta: As2Metadata): Record<string, string> =>
  Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined)) as Record<
    string,
    string
  >;

/** A sink that adds AS2 metadata to every file and receives it on `channel`. */
export function withAs2Metadata(
  sink: ReceiveSink,
  meta: As2Metadata,
  channel?: Parameters<ReceiveSink['receive']>[1],
): ReceiveSink {
  return {
    receive(tenantId, received, file, opts) {
      const withMeta: IncomingFile = { ...file, meta: { ...file.meta, ...metaRecord(meta) } };
      return sink.receive(tenantId, channel ?? received, withMeta, opts);
    },
  };
}

/**
 * A poll source for the inbox, where one exists outside AWS: the local stub's folder. In AWS the
 * inbox is push only, through `receiveAs2Event`.
 */
export interface As2InboxSource {
  list(
    tenantId: string,
    channelId: string,
    s: As2InboundSettings,
  ): AsyncIterable<IncomingFile> | Promise<IncomingFile[]>;
  afterStore(file: IncomingFile, s: As2InboundSettings): Promise<void>;
  /** The configuration check of `test`. */
  check(s: As2InboundSettings): Promise<void>;
}

export interface As2InboundOptions {
  /** The local stub's inbox; absent in AWS, where the adapter has no poll. */
  inbox?: As2InboxSource;
}

/** Inbound `as2`: push in AWS; with an inbox source (the local stub), also a poll. */
export function createAs2InboundAdapter(
  options: As2InboundOptions = {},
): InboundChannelAdapter<As2InboundSettings> {
  const { inbox } = options;
  const adapter: InboundChannelAdapter<As2InboundSettings> = {
    type: AS2_CHANNEL_TYPE,
    settings: as2InboundSettingsSchema,
    secretFields: AS2_SECRET_FIELDS,
    async test(s) {
      // The ids were checked for shape by the settings schema; the agreement itself is created
      // with the server in WP-602. Locally, the stub's inbox folder must be usable.
      await inbox?.check(s);
      return { ok: true, latencyMs: null, errorCode: null, message: null };
    },
  };
  if (inbox !== undefined) {
    adapter.poll = logPollRefusals(async function* (ctx, s: As2InboundSettings) {
      yield* await inbox.list(ctx.tenantId, ctx.channel.id, s);
    });
    adapter.afterStore = (file, s) => inbox.afterStore(file, s);
  }
  return adapter;
}

/** The AS2 metadata of a Transfer Family payload event. */
export function as2MetadataOf(detail: {
  'as2-from'?: string | undefined;
  'as2-to'?: string | undefined;
  'as2-message-id'?: string | undefined;
}): As2Metadata {
  return metaRecord({
    as2From: detail['as2-from'],
    as2To: detail['as2-to'],
    as2MessageId: detail['as2-message-id'],
  });
}

/**
 * Receives the payload of an `AS2 Payload Receive Completed` event: the object must be in the
 * inbox layout of an inbound `as2` channel (CONFIG_INVALID otherwise), and it goes through
 * `receiveS3Object` with the AS2 ids in `meta`. Returns undefined for other detail types.
 */
export async function receiveAs2Event(
  event: unknown,
  deps: ReceiveS3ObjectDeps,
): Promise<ReceiveResult | undefined> {
  const parsed = parseAs2Event(event);
  if (parsed['detail-type'] !== AS2_PAYLOAD_RECEIVE_COMPLETED) return undefined;
  if (parsed.detail['status-code'] === 'FAILED') return undefined;
  const bucket = parsed.detail['s3-attributes']['file-bucket'];
  if (bucket === undefined) {
    throw new SpurError('CONFIG_INVALID', 'The AS2 event names no bucket');
  }
  if (deps.channel.type !== AS2_CHANNEL_TYPE) {
    throw new SpurError('CONFIG_INVALID', 'The AS2 event key does not name an as2 channel', {
      details: { channelId: deps.channel.id },
    });
  }
  const object = parseInboxKey(bucket, objectKeyOf(parsed.detail));
  return receiveS3Object(object, {
    ...deps,
    sink: withAs2Metadata(deps.sink, as2MetadataOf(parsed.detail)),
  });
}
