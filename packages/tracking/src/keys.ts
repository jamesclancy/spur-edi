import { SpurError } from '@spur/domain';

// The section 7 tracking-table key design, defined once (REQ-TRK-001). Frozen at Gate G0: a
// change here is a change request (AGENTS.md). Nothing outside packages/tracking builds a key.

/** Primary key of one tracking item. */
export interface ItemKey {
  PK: string;
  SK: string;
}

/** The 13 item types of the section 7 table. */
export const ITEM_TYPES = [
  'artifact',
  'childLink',
  'event',
  'run',
  'runCounterShard',
  'mergeBatch',
  'mergeMember',
  'counter',
  'counterAllocation',
  'inboundSeen',
  'controlNumber',
  'stateEntry',
  'configPointer',
] as const;
export type ItemType = (typeof ITEM_TYPES)[number];

/** The sparse indexes of section 7. */
export const INDEX_NAMES = ['GSI1', 'GSI2', 'GSI3', 'GSI4', 'GSI5'] as const;
export type IndexName = (typeof INDEX_NAMES)[number];

/** Number of run counter shards (REQ-TRK-003). */
export const RUN_COUNTER_SHARDS = 16;
/** Number of GSI2 shards per hour bucket. */
export const ACK_DUE_SHARDS = 8;
/** Number of GSI3 shards. */
export const LEASE_SHARDS = 16;
/** Number of GSI5 shards. */
export const QUEUED_SHARDS = 16;

const SEP = '#';

/** An input that is a whole sort key (CR-029): a non-empty string, which may contain `#`. */
function wholePart(name: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new SpurError('CONFIG_INVALID', `Tracking key part ${name} must be a non-empty string`, {
      details: { part: name },
    });
  }
  return value;
}

/**
 * One key component. It must be a non-empty string without `#`, so every key parses back to
 * exactly the inputs that built it.
 */
function part(name: string, value: unknown): string {
  const text = wholePart(name, value);
  if (text.includes(SEP)) {
    throw new SpurError('CONFIG_INVALID', `Tracking key part ${name} must not contain '#'`, {
      details: { part: name },
    });
  }
  return text;
}

function intPart(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new SpurError(
      'CONFIG_INVALID',
      `Tracking key part ${name} must be an integer from ${min} to ${max}`,
      { details: { part: name, value } },
    );
  }
  return value;
}

/** `T#<tenantId>#`: the start of every tenant item's partition key. */
export function tenantPrefix(tenantId: string): string {
  return `T${SEP}${part('tenantId', tenantId)}${SEP}`;
}

const META = 'META';

/** Zero-padded run counter shard, `00`..`15`. */
export function runCounterShardId(shard: number): string {
  return String(intPart('shard', shard, 0, RUN_COUNTER_SHARDS - 1)).padStart(2, '0');
}

/** Event sequence numbers are zero-padded so events sort in order within one timestamp. */
export const EVENT_SEQ_WIDTH = 6;
const MAX_EVENT_SEQ = 10 ** EVENT_SEQ_WIDTH - 1;

export interface ControlNumberKeyParts {
  partnerId: string;
  standard: string;
  level: string;
  direction: string;
  value: string;
}

/** Builders: one per item type of section 7. */
export const keys = {
  artifact(tenantId: string, artifactId: string): ItemKey {
    return { PK: artifactPk(tenantId, artifactId), SK: META };
  },
  childLink(tenantId: string, parentId: string, childId: string): ItemKey {
    return { PK: artifactPk(tenantId, parentId), SK: `C${SEP}${part('childId', childId)}` };
  },
  event(tenantId: string, artifactId: string, at: string, seq: number): ItemKey {
    const s = String(intPart('seq', seq, 0, MAX_EVENT_SEQ)).padStart(EVENT_SEQ_WIDTH, '0');
    return { PK: artifactPk(tenantId, artifactId), SK: `E${SEP}${part('at', at)}${SEP}${s}` };
  },
  run(tenantId: string, runId: string): ItemKey {
    return { PK: runPk(tenantId, runId), SK: META };
  },
  runCounterShard(tenantId: string, runId: string, shard: number): ItemKey {
    return { PK: runPk(tenantId, runId), SK: `N${SEP}${runCounterShardId(shard)}` };
  },
  mergeBatch(tenantId: string, mergeKey: string, batchId: string): ItemKey {
    return { PK: mergePk(tenantId, mergeKey), SK: `B${SEP}${part('batchId', batchId)}` };
  },
  mergeMember(tenantId: string, mergeKey: string, batchId: string, artifactId: string): ItemKey {
    return {
      PK: mergePk(tenantId, mergeKey),
      SK: `${prefixes.mergeMembers(batchId)}${part('artifactId', artifactId)}`,
    };
  },
  counter(tenantId: string, key: string): ItemKey {
    return { PK: `${tenantPrefix(tenantId)}CTR${SEP}${part('counterKey', key)}`, SK: META };
  },
  counterAllocation(tenantId: string, artifactId: string, key: string, callIndex: number): ItemKey {
    const index = intPart('callIndex', callIndex, 0, Number.MAX_SAFE_INTEGER);
    return {
      PK: artifactPk(tenantId, artifactId),
      SK: `CTR${SEP}${part('counterKey', key)}${SEP}${index}`,
    };
  },
  inboundSeen(tenantId: string, channelId: string, sha256: string, filename: string): ItemKey {
    return {
      PK: `${tenantPrefix(tenantId)}SEEN${SEP}${part('channelId', channelId)}${SEP}${part('sha256', sha256)}`,
      SK: wholePart('filename', filename),
    };
  },
  controlNumber(tenantId: string, k: ControlNumberKeyParts): ItemKey {
    const pk = [
      'CN',
      part('partnerId', k.partnerId),
      part('standard', k.standard),
      part('level', k.level),
      part('direction', k.direction),
    ].join(SEP);
    return { PK: `${tenantPrefix(tenantId)}${pk}`, SK: wholePart('value', k.value) };
  },
  stateEntry(tenantId: string, namespace: string, key: string): ItemKey {
    return {
      PK: `${tenantPrefix(tenantId)}ST${SEP}${part('namespace', namespace)}`,
      SK: wholePart('stateKey', key),
    };
  },
  configPointer(tenantId: string): ItemKey {
    return { PK: `${tenantPrefix(tenantId)}CFG`, SK: META };
  },
} as const;

function artifactPk(tenantId: string, artifactId: string): string {
  return `${tenantPrefix(tenantId)}A${SEP}${part('artifactId', artifactId)}`;
}
function runPk(tenantId: string, runId: string): string {
  return `${tenantPrefix(tenantId)}R${SEP}${part('runId', runId)}`;
}
function mergePk(tenantId: string, mergeKey: string): string {
  return `${tenantPrefix(tenantId)}MB${SEP}${part('mergeKey', mergeKey)}`;
}

/** Sort-key prefixes for queries inside one partition. */
export const prefixes = {
  childLinks: `C${SEP}`,
  events: `E${SEP}`,
  runCounterShards: `N${SEP}`,
  mergeBatches: `B${SEP}`,
  mergeMembers(batchId: string): string {
    return `M${SEP}${part('batchId', batchId)}${SEP}`;
  },
  counterAllocations: `CTR${SEP}`,
  /** Partition-key prefix of the counters whose key starts with `keyPrefix` (may be empty). */
  counterPartitions(tenantId: string, keyPrefix: string): string {
    if (keyPrefix !== '') part('counterKeyPrefix', keyPrefix);
    return `${tenantPrefix(tenantId)}CTR${SEP}${keyPrefix}`;
  },
} as const;

/** Sort key of the counter, inbound-seen, state and config items that use `META`. */
export const META_SK = META;

// ---------------------------------------------------------------------------------------------
// Indexes

/** FNV-1a 32-bit hash: stable across processes and releases, so shard choice never moves. */
export function stableHash(value: string): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(value)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** GSI2 shard of an artifact, 0..7. */
export function ackDueShard(artifactId: string): number {
  return stableHash(part('artifactId', artifactId)) % ACK_DUE_SHARDS;
}
/** GSI3 shard of an artifact, 0..15. */
export function leaseShard(artifactId: string): number {
  return stableHash(part('artifactId', artifactId)) % LEASE_SHARDS;
}
/** GSI5 shard of an artifact, 0..15. */
export function queuedShard(artifactId: string): number {
  return stableHash(part('artifactId', artifactId)) % QUEUED_SHARDS;
}

const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):\d{2}:\d{2}(\.\d{1,9})?Z$/;

/** The `yyyymmddhh` hour bucket (UTC) of an ISO 8601 UTC timestamp. */
export function ackDueBucket(isoTime: string): string {
  const m = ISO_UTC.exec(isoTime);
  if (m === null) {
    throw new SpurError('CONFIG_INVALID', 'ackDueAt must be an ISO 8601 UTC timestamp', {
      details: { part: 'ackDueAt' },
    });
  }
  return `${m[1]}${m[2]}${m[3]}${m[4]}`;
}

export interface Gsi1Key {
  GSI1PK: string;
  GSI1SK: string;
}
export interface Gsi2Key {
  GSI2PK: string;
  GSI2SK: string;
}
export interface Gsi3Key {
  GSI3PK: string;
  GSI3SK: string;
}
export interface Gsi4Key {
  GSI4PK: string;
  GSI4SK: string;
}
export interface Gsi5Key {
  GSI5PK: string;
  GSI5SK: string;
}

export const indexKeys = {
  /** GSI1 ack match: `T#<t>#CTL#<partnerId>#<controlRef>` / createdAt. */
  gsi1(tenantId: string, partnerId: string, controlRef: string, createdAt: string): Gsi1Key {
    return {
      GSI1PK: indexPk.gsi1(tenantId, partnerId, controlRef),
      GSI1SK: part('createdAt', createdAt),
    };
  },
  /** GSI2 ack due: `ACKDUE#<yyyymmddhh>#<0..7>` / ackDueAt. */
  gsi2(artifactId: string, ackDueAt: string): Gsi2Key {
    return {
      GSI2PK: indexPk.gsi2(ackDueBucket(ackDueAt), ackDueShard(artifactId)),
      GSI2SK: ackDueAt,
    };
  },
  /** GSI3 stuck leases: `PROC#<0..15>` / leaseUntil. */
  gsi3(artifactId: string, leaseUntil: string): Gsi3Key {
    return { GSI3PK: indexPk.gsi3(leaseShard(artifactId)), GSI3SK: part('leaseUntil', leaseUntil) };
  },
  /** GSI4 run list (CR-033): `T#<t>#RUNS` / `<startedAt>#<runId>`. */
  gsi4(tenantId: string, startedAt: string, runId: string): Gsi4Key {
    return {
      GSI4PK: indexPk.gsi4(tenantId),
      GSI4SK: `${part('startedAt', startedAt)}${SEP}${part('runId', runId)}`,
    };
  },
  /** GSI5 queued (CR-035): `QUEUED#<0..15>` / updatedAt. */
  gsi5(artifactId: string, updatedAt: string): Gsi5Key {
    return { GSI5PK: indexPk.gsi5(queuedShard(artifactId)), GSI5SK: part('updatedAt', updatedAt) };
  },
  /** GSI5 merge files (CR-036): `MERGEQ#<0..15>` / updatedAt. */
  gsi5Merge(artifactId: string, updatedAt: string): Gsi5Key {
    return {
      GSI5PK: indexPk.gsi5Merge(queuedShard(artifactId)),
      GSI5SK: part('updatedAt', updatedAt),
    };
  },
} as const;

export const indexPk = {
  gsi1(tenantId: string, partnerId: string, controlRef: string): string {
    return `${tenantPrefix(tenantId)}CTL${SEP}${part('partnerId', partnerId)}${SEP}${part('controlRef', controlRef)}`;
  },
  gsi2(bucket: string, shard: number): string {
    if (!/^\d{10}$/.test(bucket)) {
      throw new SpurError('CONFIG_INVALID', 'Ack-due bucket must be yyyymmddhh', {
        details: { part: 'bucket' },
      });
    }
    return `ACKDUE${SEP}${bucket}${SEP}${intPart('shard', shard, 0, ACK_DUE_SHARDS - 1)}`;
  },
  gsi3(shard: number): string {
    return `PROC${SEP}${intPart('shard', shard, 0, LEASE_SHARDS - 1)}`;
  },
  gsi4(tenantId: string): string {
    return `${tenantPrefix(tenantId)}RUNS`;
  },
  gsi5(shard: number): string {
    return `QUEUED${SEP}${intPart('shard', shard, 0, QUEUED_SHARDS - 1)}`;
  },
  gsi5Merge(shard: number): string {
    return `MERGEQ${SEP}${intPart('shard', shard, 0, QUEUED_SHARDS - 1)}`;
  },
} as const;

// ---------------------------------------------------------------------------------------------
// Parsers

export type ParsedItemKey =
  | { type: 'artifact'; tenantId: string; artifactId: string }
  | { type: 'childLink'; tenantId: string; parentId: string; childId: string }
  | { type: 'event'; tenantId: string; artifactId: string; at: string; seq: number }
  | { type: 'run'; tenantId: string; runId: string }
  | { type: 'runCounterShard'; tenantId: string; runId: string; shard: number }
  | { type: 'mergeBatch'; tenantId: string; mergeKey: string; batchId: string }
  | {
      type: 'mergeMember';
      tenantId: string;
      mergeKey: string;
      batchId: string;
      artifactId: string;
    }
  | { type: 'counter'; tenantId: string; key: string }
  | {
      type: 'counterAllocation';
      tenantId: string;
      artifactId: string;
      key: string;
      callIndex: number;
    }
  | { type: 'inboundSeen'; tenantId: string; channelId: string; sha256: string; filename: string }
  | ({ type: 'controlNumber'; tenantId: string } & ControlNumberKeyParts)
  | { type: 'stateEntry'; tenantId: string; namespace: string; key: string }
  | { type: 'configPointer'; tenantId: string };

function unparsable(key: ItemKey): SpurError {
  return new SpurError('INTERNAL', 'Not a section 7 tracking key', {
    details: { PK: key.PK, SK: key.SK },
  });
}

/** Parses a primary key back to its item type and inputs; throws on anything else. */
export function parseItemKey(key: ItemKey): ParsedItemKey {
  const pk = key.PK.split(SEP);
  // In these partitions the whole sort key is one input, which may contain `#` (CR-029).
  const whole = pk[2] === 'SEEN' || pk[2] === 'CN' || pk[2] === 'ST';
  const sk = whole ? [key.SK] : key.SK.split(SEP);
  if (pk[0] !== 'T' || pk.some((p) => p === '') || sk.some((p) => p === '')) {
    throw unparsable(key);
  }
  const tenantId = pk[1] as string;
  const kind = pk[2];
  const rest = pk.slice(3);
  const one = rest.length === 1 ? (rest[0] as string) : undefined;
  if (kind === 'A' && one !== undefined) {
    if (key.SK === META) return { type: 'artifact', tenantId, artifactId: one };
    if (sk[0] === 'C' && sk.length === 2) {
      return { type: 'childLink', tenantId, parentId: one, childId: sk[1] as string };
    }
    if (sk[0] === 'E' && sk.length === 3 && /^\d+$/.test(sk[2] as string)) {
      return {
        type: 'event',
        tenantId,
        artifactId: one,
        at: sk[1] as string,
        seq: Number(sk[2]),
      };
    }
    if (sk[0] === 'CTR' && sk.length === 3 && /^\d+$/.test(sk[2] as string)) {
      return {
        type: 'counterAllocation',
        tenantId,
        artifactId: one,
        key: sk[1] as string,
        callIndex: Number(sk[2]),
      };
    }
  }
  if (kind === 'R' && one !== undefined) {
    if (key.SK === META) return { type: 'run', tenantId, runId: one };
    if (sk[0] === 'N' && sk.length === 2 && /^(0\d|1[0-5])$/.test(sk[1] as string)) {
      return { type: 'runCounterShard', tenantId, runId: one, shard: Number(sk[1]) };
    }
  }
  if (kind === 'MB' && one !== undefined) {
    if (sk[0] === 'B' && sk.length === 2) {
      return { type: 'mergeBatch', tenantId, mergeKey: one, batchId: sk[1] as string };
    }
    if (sk[0] === 'M' && sk.length === 3) {
      return {
        type: 'mergeMember',
        tenantId,
        mergeKey: one,
        batchId: sk[1] as string,
        artifactId: sk[2] as string,
      };
    }
  }
  if (kind === 'CTR' && one !== undefined && key.SK === META) {
    return { type: 'counter', tenantId, key: one };
  }
  if (kind === 'SEEN' && rest.length === 2) {
    return {
      type: 'inboundSeen',
      tenantId,
      channelId: rest[0] as string,
      sha256: rest[1] as string,
      filename: key.SK,
    };
  }
  if (kind === 'CN' && rest.length === 4) {
    return {
      type: 'controlNumber',
      tenantId,
      partnerId: rest[0] as string,
      standard: rest[1] as string,
      level: rest[2] as string,
      direction: rest[3] as string,
      value: key.SK,
    };
  }
  if (kind === 'ST' && one !== undefined) {
    return { type: 'stateEntry', tenantId, namespace: one, key: key.SK };
  }
  if (kind === 'CFG' && rest.length === 0 && key.SK === META) {
    return { type: 'configPointer', tenantId };
  }
  throw unparsable(key);
}

export type ParsedIndexPk =
  | { index: 'GSI1'; tenantId: string; partnerId: string; controlRef: string }
  | { index: 'GSI2'; bucket: string; shard: number }
  | { index: 'GSI3'; shard: number }
  | { index: 'GSI4'; tenantId: string }
  | { index: 'GSI5'; family: 'queued'; shard: number }
  | { index: 'GSI5'; family: 'merge'; shard: number };

/** Parses an index partition key back to its index and inputs; throws on anything else. */
export function parseIndexPk(pk: string): ParsedIndexPk {
  const p = pk.split(SEP);
  if (p.length === 5 && p[0] === 'T' && p[2] === 'CTL' && p.every((x) => x !== '')) {
    return {
      index: 'GSI1',
      tenantId: p[1] as string,
      partnerId: p[3] as string,
      controlRef: p[4] as string,
    };
  }
  if (p.length === 3 && p[0] === 'ACKDUE' && /^\d{10}$/.test(p[1] as string)) {
    const shard = Number(p[2]);
    if (/^[0-7]$/.test(p[2] as string)) return { index: 'GSI2', bucket: p[1] as string, shard };
  }
  if (p.length === 2 && p[0] === 'PROC' && /^(\d|1[0-5])$/.test(p[1] as string)) {
    return { index: 'GSI3', shard: Number(p[1]) };
  }
  if (p.length === 3 && p[0] === 'T' && p[1] !== '' && p[2] === 'RUNS') {
    return { index: 'GSI4', tenantId: p[1] as string };
  }
  if (p.length === 2 && p[0] === 'QUEUED' && /^(\d|1[0-5])$/.test(p[1] as string)) {
    return { index: 'GSI5', family: 'queued', shard: Number(p[1]) };
  }
  if (p.length === 2 && p[0] === 'MERGEQ' && /^(\d|1[0-5])$/.test(p[1] as string)) {
    return { index: 'GSI5', family: 'merge', shard: Number(p[1]) };
  }
  throw new SpurError('INTERNAL', 'Not a section 7 index key', { details: { pk } });
}
