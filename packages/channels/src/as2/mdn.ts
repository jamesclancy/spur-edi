import { SpurError } from '@spur/domain';
import type { Clock, NewArtifactEvent, TrackingStore } from '@spur/ports';
import { z } from 'zod';
import type { ChannelLogger } from '../types.ts';

// REQ-CH-010, Q-053 (answered): MDN results arrive as Transfer Family events through EventBridge
// and are recorded as one artifact event on the outbound file artifact. No artifact field or
// status changes. P6 (WP-602) picks the Lambda that calls this; the local stub calls it with a
// synthetic event. SPEC-Q-053

/** Detail types of the AWS Transfer Family AS2 events this handler records. */
export const AS2_MDN_RECEIVE_COMPLETED = 'AS2 MDN Receive Completed';
export const AS2_MDN_RECEIVE_FAILED = 'AS2 MDN Receive Failed';
export const AS2_PAYLOAD_SEND_FAILED = 'AS2 Payload Send Failed';
export const AS2_PAYLOAD_RECEIVE_COMPLETED = 'AS2 Payload Receive Completed';

/** Artifact event code for a positive MDN (Q-053). */
export const AS2_MDN_EVENT_CODE = 'AS2_MDN';

const id = z.string().min(1).max(1024);

/** The `detail` fields this package reads; the event carries more, which are ignored. */
const detailSchema = z.object({
  's3-attributes': z.object({
    'file-bucket': z.string().min(1).max(255).optional(),
    'file-key': z.string().min(1).max(4096),
  }),
  'status-code': z.enum(['COMPLETED', 'FAILED', 'PROCESSING']).optional(),
  'transfer-id': id.optional(),
  'connector-id': id.optional(),
  'agreement-id': id.optional(),
  'server-id': id.optional(),
  'as2-message-id': id.optional(),
  'as2-from': id.optional(),
  'as2-to': id.optional(),
  'mdn-message-id': id.optional(),
  disposition: z.string().max(1024).optional(),
  'failure-code': z.string().max(256).optional(),
});

/** An EventBridge event from Transfer Family (source `aws.transfer`) for an AS2 transfer. */
export const as2EventSchema = z.object({
  source: z.literal('aws.transfer'),
  'detail-type': z.string().min(1).max(256),
  time: z.string().optional(),
  detail: detailSchema,
});
export type As2Event = z.infer<typeof as2EventSchema>;
export type As2EventDetail = z.infer<typeof detailSchema>;

/** Parses a Transfer Family AS2 event; CONFIG_INVALID with the issue paths when malformed. */
export function parseAs2Event(event: unknown): As2Event {
  const parsed = as2EventSchema.safeParse(event);
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', 'Malformed Transfer Family AS2 event', {
      details: { paths: parsed.error.issues.map((i) => i.path.join('.')) },
      cause: parsed.error,
    });
  }
  return parsed.data;
}

/** Event keys may start with `/` (the Transfer Family path form); S3 keys do not. */
export const objectKeyOf = (detail: As2EventDetail): string =>
  detail['s3-attributes']['file-key'].replace(/^\/+/, '');

const uuid = z.uuid();
/** Folder of the copies an AS2 send transfers (section 7, Q-264). */
const AS2_FOLDER = 'as2';

/**
 * Tenant and file artifact id from a section 7 outbound key, or null for any other key. Two forms:
 * `t/<tenantId>/out/.../<fileArtifactId>` and the copy an AS2 send transfers under the file's own
 * name, `t/<tenantId>/out/.../as2/<fileArtifactId>/<filename>` (Q-264). Below `as2/` the id is
 * found by position only, because a filename can itself be a UUID.
 */
export function parseOutboundKey(key: string): { tenantId: string; artifactId: string } | null {
  const [root, tenantId, out, ...path] = key.split('/');
  if (root !== 't' || out !== 'out' || path.includes('')) return null;
  // The first `as2` is the folder; a later one can only be the filename.
  const folder = path.indexOf(AS2_FOLDER);
  if (folder !== -1 && path.length !== folder + 3) return null;
  const artifactId = folder === -1 ? path.at(-1) : path[folder + 1];
  if (tenantId === undefined || artifactId === undefined) return null;
  if (!uuid.safeParse(tenantId).success || !uuid.safeParse(artifactId).success) return null;
  return { tenantId, artifactId };
}

export type MdnStatus = 'positive' | 'negative' | 'failed';

/**
 * RFC 4130 section 7.4.3 vocabulary: a disposition of `processed`, optionally with a
 * `/warning` modifier, is positive; `processed/error`, `processed/failure` and `failed` are not.
 */
export function isPositiveDisposition(disposition: string | undefined): boolean {
  if (disposition === undefined) return false;
  const type = disposition
    .slice(disposition.indexOf(';') + 1)
    .trim()
    .toLowerCase();
  return type === 'processed' || type.startsWith('processed/warning');
}

/** The MDN outcome an event reports, or undefined when it reports none (other detail types). */
export function mdnStatusOf(event: As2Event): MdnStatus | undefined {
  const status = event.detail['status-code'];
  if (status === 'PROCESSING') return undefined;
  switch (event['detail-type']) {
    case AS2_MDN_RECEIVE_COMPLETED:
      if (status === 'FAILED') return 'failed';
      return isPositiveDisposition(event.detail.disposition) ? 'positive' : 'negative';
    case AS2_MDN_RECEIVE_FAILED:
    case AS2_PAYLOAD_SEND_FAILED:
      return 'failed';
    default:
      return undefined;
  }
}

export interface HandleAs2EventDeps {
  tracking: Pick<TrackingStore, 'getArtifact' | 'appendEvents' | 'listEvents'>;
  clock: Clock;
  logger: ChannelLogger;
  /** The payload bucket; when set, events for objects in another bucket are dropped. */
  bucket?: string;
}

export type HandleAs2EventResult =
  | { outcome: 'recorded'; tenantId: string; artifactId: string; status: MdnStatus }
  | { outcome: 'duplicate'; tenantId: string; artifactId: string }
  | { outcome: 'ignored' }
  | { outcome: 'dropped'; reason: 'key' | 'bucket' | 'artifact' };

const RECORDED_CODES = new Set([AS2_MDN_EVENT_CODE, 'CHANNEL_REJECTED']);

async function alreadyRecorded(
  deps: HandleAs2EventDeps,
  tenantId: string,
  artifactId: string,
  transferId: string,
): Promise<boolean> {
  let cursor: string | undefined;
  do {
    const page = await deps.tracking.listEvents(tenantId, artifactId, {
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const e of page.items) {
      if (RECORDED_CODES.has(e.code ?? '') && e.data?.transferId === transferId) return true;
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return false;
}

const MESSAGES: Record<MdnStatus, string> = {
  positive: 'The partner returned a positive MDN',
  negative: 'The partner returned a negative MDN',
  failed: 'The AS2 send or its MDN failed',
};

/**
 * Records the MDN outcome of a Transfer Family AS2 event on the outbound file artifact (Q-053):
 * `info` AS2_MDN for a positive MDN, `error` CHANNEL_REJECTED for a negative or failed one, with
 * the MDN status and message ids in `data`. Malformed events throw CONFIG_INVALID; events of
 * other detail types are ignored; events for keys outside `t/<tenantId>/out/`, other buckets or
 * unknown artifacts are logged and dropped. A repeat for the same transfer appends nothing.
 */
export async function handleAs2Event(
  event: unknown,
  deps: HandleAs2EventDeps,
): Promise<HandleAs2EventResult> {
  const parsed = parseAs2Event(event);
  const status = mdnStatusOf(parsed);
  if (status === undefined) return { outcome: 'ignored' };
  const { detail } = parsed;
  // Key and failure message are never logged: they can carry partner file names.
  const log = { detailType: parsed['detail-type'], transferId: detail['transfer-id'] };
  const bucket = detail['s3-attributes']['file-bucket'];
  if (deps.bucket !== undefined && bucket !== deps.bucket) {
    deps.logger.warn('channel.as2.event_dropped', { ...log, reason: 'bucket' });
    return { outcome: 'dropped', reason: 'bucket' };
  }
  const target = parseOutboundKey(objectKeyOf(detail));
  if (target === null) {
    deps.logger.warn('channel.as2.event_dropped', { ...log, reason: 'key' });
    return { outcome: 'dropped', reason: 'key' };
  }
  const { tenantId, artifactId } = target;
  const artifact = await deps.tracking.getArtifact(tenantId, artifactId);
  if (artifact === null || artifact.kind !== 'file' || artifact.direction !== 'out') {
    deps.logger.warn('channel.as2.event_dropped', { ...log, tenantId, reason: 'artifact' });
    return { outcome: 'dropped', reason: 'artifact' };
  }
  // Transfer Family names the transfer in every send event; the message id is the fallback.
  const transferId = detail['transfer-id'] ?? detail['as2-message-id'];
  if (transferId !== undefined && (await alreadyRecorded(deps, tenantId, artifactId, transferId))) {
    return { outcome: 'duplicate', tenantId, artifactId };
  }
  const data: Record<string, unknown> = { mdnStatus: status };
  if (transferId !== undefined) data.transferId = transferId;
  if (detail['connector-id'] !== undefined) data.connectorId = detail['connector-id'];
  if (detail['as2-message-id'] !== undefined) data.messageId = detail['as2-message-id'];
  if (detail['mdn-message-id'] !== undefined) data.mdnMessageId = detail['mdn-message-id'];
  if (detail.disposition !== undefined) data.disposition = detail.disposition;
  if (detail['failure-code'] !== undefined) data.failureCode = detail['failure-code'];
  const record: NewArtifactEvent = {
    at: deps.clock.now().toISOString(),
    level: status === 'positive' ? 'info' : 'error',
    code: status === 'positive' ? AS2_MDN_EVENT_CODE : 'CHANNEL_REJECTED',
    message: MESSAGES[status],
    data,
  };
  await deps.tracking.appendEvents(tenantId, artifactId, [record]);
  deps.logger.info('channel.as2.mdn_recorded', { ...log, tenantId, artifactId, status });
  return { outcome: 'recorded', tenantId, artifactId, status };
}
