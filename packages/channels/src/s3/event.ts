import { SpurError } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { z } from 'zod';
import type { ReceiveResult, ReceiveSink } from '../sink.ts';
import type { IncomingFile } from '../types.ts';
import type { S3ChannelClient } from './client.ts';

// Section 8 run mode "Event": an object created in the push drop zone
// `t/<tenantId>/inbox/<channelId>/<uploadId>` (section 7) is received as exactly that file.
// The Lambda wiring is WP-602; this is the handler-independent part (REQ-ARC-005).

const recordSchema = z.object({
  eventSource: z.literal('aws:s3'),
  eventName: z.string().min(1),
  s3: z.object({
    bucket: z.object({ name: z.string().min(3).max(63) }),
    object: z.object({
      key: z.string().min(1).max(4096),
      size: z.number().int().nonnegative().optional(),
    }),
  }),
});

/** An S3 event notification (the `Records` form S3 sends to Lambda, SQS and SNS). */
export const s3EventSchema = z.object({ Records: z.array(recordSchema).min(1) });

/** One created inbox object, from one record of an S3 event. */
export interface ParsedS3Object {
  tenantId: string;
  channelId: string;
  bucket: string;
  /** The decoded object key. */
  key: string;
  /** The last key segment, used as the file name. */
  uploadId: string;
  size?: number;
}

const INBOX_KEY = /^t\/([^/]+)\/inbox\/([^/]+)\/([^/]+)$/;
const uuid = z.uuid();

/** S3 event keys are URL-encoded, with `+` for a space. */
function decodeKey(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    throw new SpurError('CONFIG_INVALID', 'S3 event key is not valid URL encoding');
  }
}

/**
 * Parses an S3 event notification. Every record must be well formed (otherwise CONFIG_INVALID
 * with the Zod error as its cause); records other than `ObjectCreated:*` are left out; a created
 * key outside `t/<tenantId>/inbox/<channelId>/<uploadId>` fails with CONFIG_INVALID.
 */
export function parseS3Event(event: unknown): ParsedS3Object[] {
  const parsed = s3EventSchema.safeParse(event);
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', 'Malformed S3 event notification', {
      details: { paths: parsed.error.issues.map((i) => i.path.join('.')) },
      cause: parsed.error,
    });
  }
  const objects: ParsedS3Object[] = [];
  for (const record of parsed.data.Records) {
    if (!record.eventName.startsWith('ObjectCreated:')) continue;
    objects.push(
      parseInboxKey(record.s3.bucket.name, decodeKey(record.s3.object.key), record.s3.object.size),
    );
  }
  return objects;
}

/**
 * One inbox object from its bucket and decoded key; CONFIG_INVALID when the key is outside
 * `t/<tenantId>/inbox/<channelId>/<uploadId>`. Shared with the `as2` event path (WP-407).
 */
export function parseInboxKey(bucket: string, key: string, size?: number): ParsedS3Object {
  const match = INBOX_KEY.exec(key);
  const [, tenantId, channelId, uploadId] = match ?? [];
  if (
    tenantId === undefined ||
    channelId === undefined ||
    uploadId === undefined ||
    !uuid.safeParse(tenantId).success ||
    !uuid.safeParse(channelId).success ||
    uploadId === '.' ||
    uploadId === '..'
  ) {
    // The key is not logged or returned: it can carry a partner's file name.
    throw new SpurError('CONFIG_INVALID', 'S3 event key is outside the inbox layout', {
      details: { bucket },
    });
  }
  return { tenantId, channelId, bucket, key, uploadId, ...(size === undefined ? {} : { size }) };
}

export interface ReceiveS3ObjectDeps {
  /** Client for the bucket that holds the inbox (the payload bucket, section 7). */
  client: S3ChannelClient;
  sink: ReceiveSink;
  /** The channel named by the key, loaded by the caller. */
  channel: CompiledChannel;
  runId: string;
  signal?: AbortSignal;
}

/**
 * Receives one pushed inbox object: builds one `IncomingFile` for exactly that key and calls the
 * sink once. No post-action: the inbox is the platform's own drop zone. CONFIG_INVALID when the
 * channel is not the one the key names.
 */
export async function receiveS3Object(
  parsed: ParsedS3Object,
  deps: ReceiveS3ObjectDeps,
): Promise<ReceiveResult> {
  if (deps.channel.id !== parsed.channelId || deps.channel.direction !== 'in') {
    throw new SpurError('CONFIG_INVALID', 'S3 event key does not name this inbound channel', {
      details: { channelId: deps.channel.id },
    });
  }
  const file: IncomingFile = {
    remoteId: parsed.key,
    name: parsed.uploadId,
    ...(parsed.size === undefined ? {} : { size: parsed.size }),
    open: () => deps.client.get(parsed.bucket, parsed.key),
    meta: { bucket: parsed.bucket, key: parsed.key },
  };
  return deps.sink.receive(parsed.tenantId, deps.channel, file, {
    runId: deps.runId,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
}
