import { directionSchema, runTriggerSchema, SpurError } from '@spur/domain';
import type {
  ArtifactEvent,
  ConfigPointer,
  ControlNumber,
  CounterAllocation,
  CounterValue,
  InboundSeen,
  MergeBatch,
  MergeMember,
  NewInboundSeen,
  Run,
  RunCounts,
  StateEntry,
} from '@spur/ports';
import { z } from 'zod';
import type { Item } from '../item-table.ts';
import { indexKeys, keys } from '../keys.ts';
import {
  bigintSchema,
  blobRefSchema,
  compact,
  decodeWith,
  idSchema,
  intSchema,
  isoSchema,
  jsonAttribute,
  textSchema,
} from './common.ts';
import { assertItemSize, jsonSize } from './size.ts';
import { type Retention, ttlAfterDays, ttlAfterSeconds } from './ttl.ts';

// ----- Event: `T#<t>#A#<id>` / `E#<isoTime>#<seq>`, 90 days

export const newEventSchema = z.object({
  at: isoSchema,
  level: z.enum(['info', 'warn', 'error']),
  code: textSchema.optional(),
  message: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
});

const eventItemSchema = newEventSchema.extend({ artifactId: idSchema, seq: intSchema });

export function encodeEvent(tenantId: string, event: ArtifactEvent, retention: Retention): Item {
  return assertItemSize(
    compact({
      ...keys.event(tenantId, event.artifactId, event.at, event.seq),
      type: 'event',
      tenantId,
      artifactId: event.artifactId,
      at: event.at,
      seq: event.seq,
      level: event.level,
      code: event.code,
      message: event.message,
      data: event.data === undefined ? undefined : jsonAttribute(event.data, 'data'),
      ttl: ttlAfterDays(event.at, retention.eventDays),
    }),
  );
}

export function decodeEvent(item: Item): ArtifactEvent {
  return decodeWith(eventItemSchema, item, 'event') as ArtifactEvent;
}

// ----- Run: `T#<t>#R#<runId>` / `META`; shards `N#00..15`

export const newRunSchema = z.object({
  id: idSchema,
  trigger: runTriggerSchema,
  routeId: textSchema.optional(),
  open: z.boolean().optional(),
  startedAt: isoSchema,
});

const runItemSchema = newRunSchema.extend({
  tenantId: idSchema,
  status: z.enum(['running', 'ok', 'error']),
  endedAt: isoSchema.optional(),
});

export function encodeRun(run: Run, retention: Retention): Item {
  return compact({
    ...keys.run(run.tenantId, run.id),
    // GSI4 run list (CR-033); completeRun rewrites the item, so the index follows status.
    ...indexKeys.gsi4(run.tenantId, run.startedAt, run.id),
    type: 'run',
    tenantId: run.tenantId,
    id: run.id,
    trigger: run.trigger,
    routeId: run.routeId,
    status: run.status,
    // Stored only while true, so a sealed run and one that was never open look the same.
    open: run.open === true ? true : undefined,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    ttl: ttlAfterDays(run.startedAt, retention.metadataDays),
  });
}

export function decodeRun(item: Item): Run {
  return decodeWith(runItemSchema, item, 'run') as Run;
}

/** Port input: counts of a run that owns no artifacts; `pending` is rejected (CR-031). */
export const runCountsDeltaSchema = z.strictObject({
  ok: z.number().int().optional(),
  error: z.number().int().optional(),
});

/** Attributes written with an `ADD` on a shard, so a new shard item is complete. */
export function runCounterIdentity(
  tenantId: string,
  runId: string,
  shard: number,
  now: string,
  retention: Retention,
): Item {
  return {
    type: 'runCounterShard',
    tenantId,
    runId,
    shard,
    ttl: ttlAfterDays(now, retention.metadataDays),
  };
}

const runCounterItemSchema = z.object({
  pending: intSchema.default(0),
  ok: intSchema.default(0),
  error: intSchema.default(0),
});

export function decodeRunCounts(item: Item): RunCounts {
  return decodeWith(runCounterItemSchema, item, 'runCounterShard');
}

// ----- Merge batch `B#<batchId>` and member `M#<batchId>#<artifactId>`, 30 days

const mergeBatchItemSchema = z.object({
  mergeKey: textSchema,
  batchId: textSchema,
  status: z.enum(['open', 'flushing', 'flushed']),
  flushAt: isoSchema.optional(),
  memberCount: intSchema,
  // CR-040: an item written before `bytes` existed decodes as 0.
  bytes: intSchema.default(0),
});

export const mergeBatchInitSchema = z.object({
  batchId: textSchema,
  flushAt: isoSchema.optional(),
});

export function encodeMergeBatch(
  tenantId: string,
  batch: MergeBatch,
  now: string,
  retention: Retention,
): Item {
  return compact({
    ...keys.mergeBatch(tenantId, batch.mergeKey, batch.batchId),
    type: 'mergeBatch',
    tenantId,
    mergeKey: batch.mergeKey,
    batchId: batch.batchId,
    status: batch.status,
    flushAt: batch.flushAt,
    memberCount: batch.memberCount,
    bytes: batch.bytes,
    ttl: ttlAfterDays(now, retention.mergeDays),
  });
}

export function decodeMergeBatch(item: Item): MergeBatch {
  return decodeWith(mergeBatchItemSchema, item, 'mergeBatch') as MergeBatch;
}

/** Input of `addMergeMember`: `size` is the serialized document's bytes (CR-040). */
export const mergeMemberSchema = z.object({
  mergeKey: textSchema,
  batchId: textSchema,
  artifactId: idSchema,
  ref: blobRefSchema,
  size: z.number().int().nonnegative(),
});

// CR-040: an item written before `size` existed decodes as 0.
const mergeMemberItemSchema = mergeMemberSchema.extend({ size: intSchema.default(0) });

export function encodeMergeMember(
  tenantId: string,
  member: MergeMember,
  now: string,
  retention: Retention,
): Item {
  return assertItemSize({
    ...keys.mergeMember(tenantId, member.mergeKey, member.batchId, member.artifactId),
    type: 'mergeMember',
    tenantId,
    mergeKey: member.mergeKey,
    batchId: member.batchId,
    artifactId: member.artifactId,
    ref: jsonAttribute(member.ref, 'ref'),
    size: member.size,
    ttl: ttlAfterDays(now, retention.mergeDays),
  });
}

export function decodeMergeMember(item: Item): MergeMember {
  return decodeWith(mergeMemberItemSchema, item, 'mergeMember') as MergeMember;
}

// ----- Counter `T#<t>#CTR#<key>` / `META` (never expires) and allocation `CTR#<key>#<callIndex>`

export const counterKeySchema = textSchema;

const counterItemSchema = z.object({ key: textSchema, value: bigintSchema });

export function encodeCounter(tenantId: string, key: string, value: bigint): Item {
  return { ...keys.counter(tenantId, key), type: 'counter', tenantId, key, value };
}

/** Attributes written with an `ADD value` update, so a new counter item is complete. */
export function counterIdentity(tenantId: string, key: string): Item {
  return { type: 'counter', tenantId, key };
}

export function decodeCounter(item: Item): CounterValue {
  return decodeWith(counterItemSchema, item, 'counter');
}

const allocationItemSchema = z.object({
  artifactId: idSchema,
  key: textSchema,
  callIndex: intSchema,
  value: bigintSchema,
});

/** Most values one `allocateCounterRange` call takes (CR-040 open point 5). */
export const MAX_COUNTER_RANGE = 100_000;

export const counterRangeCountSchema = z.number().int().min(1).max(MAX_COUNTER_RANGE);

/**
 * Allocation item; it expires with its artifact (metadata retention). A range (CR-040) stores
 * its first value as `value` and its `count`; a single allocation has no `count`.
 */
export function encodeCounterAllocation(
  tenantId: string,
  allocation: CounterAllocation,
  now: string,
  retention: Retention,
  count?: number,
): Item {
  return compact({
    ...keys.counterAllocation(
      tenantId,
      allocation.artifactId,
      allocation.key,
      allocation.callIndex,
    ),
    type: 'counterAllocation',
    tenantId,
    artifactId: allocation.artifactId,
    key: allocation.key,
    callIndex: allocation.callIndex,
    value: allocation.value,
    count,
    ttl: ttlAfterDays(now, retention.metadataDays),
  });
}

/** A range lists as one allocation whose `value` is its first value. */
export function decodeCounterAllocation(item: Item): CounterAllocation {
  return decodeWith(allocationItemSchema, item, 'counterAllocation');
}

/** The allocation and how many values it took: 1 for a single allocation. */
export function decodeCounterRange(item: Item): { first: bigint; count: number } {
  const { value, count } = decodeWith(
    allocationItemSchema.extend({ count: intSchema.default(1) }),
    item,
    'counterAllocation',
  );
  return { first: value, count };
}

// ----- Inbound seen `T#<t>#SEEN#<channelId>#<sha256>` / `<filename>`, duplicate window

export const newInboundSeenSchema = z.object({
  channelId: textSchema,
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'must be a lower-case hex SHA-256'),
  filename: textSchema,
  seenAt: isoSchema,
  artifactId: idSchema,
  ttlSeconds: z.number().int().positive(),
});

const inboundSeenItemSchema = z.object({
  channelId: textSchema,
  sha256: textSchema,
  filename: textSchema,
  firstArtifactId: idSchema,
  seenAt: isoSchema,
});

export function encodeInboundSeen(tenantId: string, entry: NewInboundSeen): Item {
  return {
    ...keys.inboundSeen(tenantId, entry.channelId, entry.sha256, entry.filename),
    type: 'inboundSeen',
    tenantId,
    channelId: entry.channelId,
    sha256: entry.sha256,
    filename: entry.filename,
    firstArtifactId: entry.artifactId,
    seenAt: entry.seenAt,
    ttl: ttlAfterSeconds(entry.seenAt, entry.ttlSeconds),
  };
}

export function decodeInboundSeen(item: Item): InboundSeen {
  return decodeWith(inboundSeenItemSchema, item, 'inboundSeen');
}

// ----- Control number `T#<t>#CN#<partnerId>#<standard>#<level>#<direction>` / `<value>`

export const controlNumberKeySchema = z.object({
  partnerId: textSchema,
  // CR-043 point 4: TRADACOMS transmission references are control numbers too (WP-703).
  standard: z.enum(['x12', 'edifact', 'tradacoms']),
  level: textSchema,
  direction: directionSchema,
  value: textSchema,
});
export const controlNumberSchema = controlNumberKeySchema.extend({ artifactId: idSchema });

export function encodeControlNumber(
  tenantId: string,
  entry: ControlNumber,
  now: string,
  retention: Retention,
): Item {
  return {
    ...keys.controlNumber(tenantId, entry),
    type: 'controlNumber',
    tenantId,
    partnerId: entry.partnerId,
    standard: entry.standard,
    level: entry.level,
    direction: entry.direction,
    value: entry.value,
    artifactId: entry.artifactId,
    ttl: ttlAfterDays(now, retention.metadataDays),
  };
}

export function decodeControlNumber(item: Item): ControlNumber {
  return decodeWith(controlNumberSchema, item, 'controlNumber');
}

// ----- State entry `T#<t>#ST#<namespace>` / `<key>`, optional TTL

/** State values stay at or under 64 KB serialized (REQ-ST-001). */
export const STATE_VALUE_LIMIT_BYTES = 64 * 1024;

/** `incrementState` input (CR-095). */
export const stateIncrementSchema = z
  .object({
    namespace: textSchema,
    key: textSchema,
    by: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    max: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    ttlSeconds: z
      .number()
      .int()
      .positive()
      .max(366 * 24 * 60 * 60),
  })
  .strict();

export const stateInputSchema = z.object({
  namespace: textSchema,
  key: textSchema,
  value: z.unknown().refine((v) => v !== undefined, 'value is required'),
  ttlSeconds: z.number().int().positive().optional(),
});

const stateItemSchema = z.object({
  namespace: textSchema,
  key: textSchema,
  /** JSON text of a `putState` value; absent on a counter entry. */
  value: z.string().optional(),
  /** The number of an `incrementState` counter entry (CR-095). */
  n: z.union([z.number(), z.bigint()]).optional(),
  version: intSchema,
  expiresAt: isoSchema.optional(),
});

/** State entry item; the value is stored as its JSON text. */
export function encodeStateEntry(
  tenantId: string,
  entry: { namespace: string; key: string; value: unknown; ttlSeconds?: number },
  version: number,
  now: string,
): Item {
  const json = JSON.stringify(entry.value);
  if (json === undefined || jsonSize(entry.value) > STATE_VALUE_LIMIT_BYTES) {
    throw new SpurError(
      'CONFIG_INVALID',
      `State value must be JSON of at most ${STATE_VALUE_LIMIT_BYTES} bytes`,
      { details: { namespace: entry.namespace, limit: STATE_VALUE_LIMIT_BYTES } },
    );
  }
  const ttl = entry.ttlSeconds === undefined ? undefined : ttlAfterSeconds(now, entry.ttlSeconds);
  return compact({
    ...keys.stateEntry(tenantId, entry.namespace, entry.key),
    type: 'stateEntry',
    tenantId,
    namespace: entry.namespace,
    key: entry.key,
    value: json,
    version,
    expiresAt:
      entry.ttlSeconds === undefined
        ? undefined
        : new Date(Date.parse(now) + entry.ttlSeconds * 1000).toISOString(),
    ttl,
  });
}

export function decodeStateEntry(item: Item): StateEntry {
  const { value, n, ...rest } = decodeWith(stateItemSchema, item, 'stateEntry');
  if (value !== undefined) return { ...rest, value: JSON.parse(value) as unknown };
  if (n !== undefined) return { ...rest, value: Number(n) };
  throw new SpurError('INTERNAL', 'Corrupt tracking item of type stateEntry', {
    details: { type: 'stateEntry', PK: item.PK, SK: item.SK, problems: ['value'] },
  });
}

// ----- Config pointer `T#<t>#CFG` / `META` (never expires)

export const configPointerSchema = z.object({
  version: z.number().int().positive(),
  blobKey: textSchema,
});

export function encodeConfigPointer(tenantId: string, pointer: ConfigPointer): Item {
  return {
    ...keys.configPointer(tenantId),
    type: 'configPointer',
    tenantId,
    version: pointer.version,
    blobKey: pointer.blobKey,
  };
}

export function decodeConfigPointer(item: Item): ConfigPointer {
  return decodeWith(configPointerSchema.extend({ version: intSchema }), item, 'configPointer');
}
