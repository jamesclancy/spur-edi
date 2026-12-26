import { SpurError } from '@spur/domain';
import type { TrackingChangeRecord } from '@spur/search';
import { decodeArtifact, decodeEvent, type Item, parseItemKey } from '@spur/tracking';

// WP-609: tracking changes as rows of the Iceberg tables `artifacts` and `artifact_events`
// (section 7 Analytics). Rows carry ids, states and codes, never payload bytes, trees, file
// names, error or script text, or secret values (REQ-SEC-003, REQ-CON-008). Keys are only parsed, with
// `parseItemKey` from packages/tracking (REQ-TRK-001).

export const ANALYTICS_TABLES = ['artifacts', 'artifact_events'] as const;
export type AnalyticsTable = (typeof ANALYTICS_TABLES)[number];

/** A stream change with the time DynamoDB recorded it (epoch seconds), when Lambda gives it. */
export interface AnalyticsChange extends TrackingChangeRecord {
  approximateCreationDateTime?: number;
}

interface RowBase {
  /** Firehose routes each row to this table (its metadata extraction query reads it). */
  destination_table: AnalyticsTable;
  tenant_id: string;
  /** The UTC date of `changed_at`, `YYYY-MM-DD`. */
  day: string;
  changed_at: string;
  artifact_id: string;
}

export interface ArtifactRow extends RowBase {
  destination_table: 'artifacts';
  change: TrackingChangeRecord['eventName'];
  kind: string;
  direction: string;
  stage: string;
  status: string;
  editype: string | null;
  message_type: string | null;
  from_partner_id: string | null;
  to_partner_id: string | null;
  business_ref: string | null;
  control_ref: string | null;
  test: boolean;
  run_id: string;
  route_id: string | null;
  channel_id: string | null;
  /** JSON array of ids. */
  parent_ids: string;
  mapping_version_id: string | null;
  attempt: number;
  error_code: string | null;
  ack_state: string;
  ack_due_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface EventRow extends RowBase {
  destination_table: 'artifact_events';
  seq: number;
  level: string;
  code: string | null;
  /**
   * SPEC-Q-850 point 5: the message of an `info` event whose code is in `FIXED_MESSAGE_CODES`;
   * null otherwise, so error text, `ctx.fail()` and `ctx.skip()` text never reach a row.
   */
  message: string | null;
  /** JSON text of the allow-listed `data` (`safeEventData`), else null. */
  data: string | null;
}

export type AnalyticsRow = ArtifactRow | EventRow;

/** Strings longer than this in event data may be copied content: the value is dropped. */
const MAX_DATA_STRING = 200;

/**
 * SPEC-Q-850 point 2: the event `data` keys analytics keeps, taken from the events the engine, the
 * API and the channels write. Ids, counts, states, times and codes only. Left out on purpose:
 * `remoteName` (`FILE_SENT`) and `filename` (deliver retry), which a mapping's filename hook
 * sets; `reason` (operator discard, ack not sent), free text; `mergeKey`, `remoteId`, `notes`,
 * `repeats` and `candidates`; and any key not listed, such as one a script or hook adds.
 */
export const EVENT_DATA_KEYS: ReadonlySet<string> = new Set([
  // parse attempts, duplicate control numbers, flush
  'count',
  'documents',
  'batchId',
  'fileId',
  // acknowledgements: match, generate, translate, sweep
  'messageType',
  'reference',
  'partnerId',
  'acknowledgementId',
  'ackState',
  'previous',
  'ackDueAt',
  'field',
  // delivery: retry, upload, receipt
  'failures',
  'retryAt',
  'uploadStarted',
  'bytes',
  'alreadyPresent',
  'responseArtifactId',
  'channelId',
  'startedAt',
  'completedAt',
  // merge batches
  'legId',
  'policy',
  'windowSeconds',
  // operator actions
  'actor',
  'previousRunId',
  'from',
  // AS2 MDN (channels as2/mdn.ts)
  'mdnStatus',
  'transferId',
  'connectorId',
  'messageId',
  'mdnMessageId',
  'disposition',
  'failureCode',
]);

/**
 * SPEC-Q-850 point 5: the `info` event codes whose message is text the engine fixes, with nothing
 * from a script, partner or document filled in. Audited writers: engine deliver/stage.ts (`SENT`,
 * `UPLOAD_STARTED`, `NOT_SENT`), flush/stage.ts (`MERGED`), envelope/merge.ts (`MERGE_BATCH`),
 * receive/sink.ts (`DUPLICATE_FILE`), runs/retry.ts, resend.ts and reprocess.ts, api
 * monitoring.ts (`DISCARDED`) and channels as2/mdn.ts (`AS2_MDN`). Left out: `SKIPPED`, whose
 * message is a script's `ctx.skip()` reason (commit.ts, parse/restart.ts), and `ACK_MATCHED`,
 * `ACK_REPLACED`, `ACK_NOTES` and `ACK_NOT_TRANSLATED`, whose text names the partner document's
 * message type. Any other code, or none, gives a null message.
 */
export const FIXED_MESSAGE_CODES: ReadonlySet<string> = new Set([
  'SENT',
  'UPLOAD_STARTED',
  'NOT_SENT',
  'MERGED',
  'MERGE_BATCH',
  'DUPLICATE_FILE',
  'RETRIED',
  'RESENT',
  'REPROCESSED',
  'DISCARDED',
  'AS2_MDN',
]);

/**
 * The allow-listed keys of event `data` whose values are numbers, booleans, nulls or strings of
 * at most 200 characters, as JSON text; null when none is left.
 */
export function safeEventData(data: Record<string, unknown> | undefined): string | null {
  if (data === undefined) return null;
  const kept = Object.entries(data).filter(
    ([key, value]) =>
      EVENT_DATA_KEYS.has(key) &&
      (value === null ||
        typeof value === 'number' ||
        typeof value === 'boolean' ||
        (typeof value === 'string' && value.length <= MAX_DATA_STRING)),
  );
  return kept.length === 0 ? null : JSON.stringify(Object.fromEntries(kept));
}

function dated(iso: string): { changed_at: string; day: string } {
  const changed = new Date(iso).toISOString();
  return { changed_at: changed, day: changed.slice(0, 10) };
}

const orNull = <T>(value: T | undefined): T | null => value ?? null;

function keyOf(change: AnalyticsChange) {
  try {
    return parseItemKey(change.keys);
  } catch {
    return undefined;
  }
}

/** True for the changes that become rows: artifact writes and removals, event writes. */
export function isAnalyticsChange(change: Pick<AnalyticsChange, 'eventName' | 'keys'>): boolean {
  const type = keyOf(change as AnalyticsChange)?.type;
  return type === 'artifact' || (type === 'event' && change.eventName !== 'REMOVE');
}

function imageOf(change: AnalyticsChange): Item {
  const image = change.eventName === 'REMOVE' ? change.oldImage : change.newImage;
  if (image === undefined) {
    throw new SpurError('FIELD_INVALID', 'Stream record has no image', { details: {} });
  }
  return image;
}

function mismatch(): SpurError {
  return new SpurError('FIELD_INVALID', 'Stream image does not match its key', { details: {} });
}

/**
 * The row for one change, or undefined for item kinds analytics does not keep (links, runs,
 * counters, ...) and for event removals (TTL expiry). Throws FIELD_INVALID for an image that does
 * not decode or does not match its key.
 */
export function toAnalyticsRow(change: AnalyticsChange): AnalyticsRow | undefined {
  if (!isAnalyticsChange(change)) return undefined;
  const key = keyOf(change);
  const image = imageOf(change);
  if (key?.type === 'event') {
    const e = decodeEvent(image);
    if (image.tenantId !== key.tenantId || e.artifactId !== key.artifactId) throw mismatch();
    return {
      destination_table: 'artifact_events',
      tenant_id: key.tenantId,
      ...dated(e.at),
      artifact_id: e.artifactId,
      seq: e.seq,
      level: e.level,
      code: orNull(e.code),
      message:
        e.level === 'info' && e.code !== undefined && FIXED_MESSAGE_CODES.has(e.code)
          ? e.message
          : null,
      data: safeEventData(e.data),
    };
  }
  const a = decodeArtifact(image);
  if (key?.type !== 'artifact' || a.tenantId !== key.tenantId || a.id !== key.artifactId) {
    throw mismatch();
  }
  // A removal is dated when DynamoDB removed the item; a write by its own `updatedAt`.
  const removedAt = change.approximateCreationDateTime;
  const at =
    change.eventName === 'REMOVE' && removedAt !== undefined
      ? new Date(removedAt * 1000).toISOString()
      : a.updatedAt;
  return {
    destination_table: 'artifacts',
    tenant_id: a.tenantId,
    ...dated(at),
    change: change.eventName,
    artifact_id: a.id,
    kind: a.kind,
    direction: a.direction,
    stage: a.stage,
    status: a.status,
    editype: orNull(a.editype),
    message_type: orNull(a.messageType),
    from_partner_id: orNull(a.fromPartnerId),
    to_partner_id: orNull(a.toPartnerId),
    business_ref: orNull(a.businessRef),
    control_ref: orNull(a.controlRef),
    test: a.test,
    run_id: a.runId,
    route_id: orNull(a.routeId),
    channel_id: orNull(a.channelId),
    parent_ids: JSON.stringify(a.parentIds),
    mapping_version_id: orNull(a.mappingVersionId),
    attempt: a.attempt,
    error_code: orNull(a.error?.code),
    ack_state: a.ackState,
    ack_due_at: orNull(a.ackDueAt),
    version: a.version,
    created_at: a.createdAt,
    updated_at: a.updatedAt,
  };
}
