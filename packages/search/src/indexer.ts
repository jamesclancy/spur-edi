import { isSpurError, SpurError } from '@spur/domain';
import type { ArtifactIndexDoc, Clock, SearchIndex } from '@spur/ports';
import { decodeArtifact, type Item, type ItemKey, parseItemKey } from '@spur/tracking';
import { z } from 'zod';
import { toIndexDoc } from './to-doc.ts';

/** A change to one tracking item, shaped like a DynamoDB Streams record with its images. */
export interface TrackingChangeRecord {
  eventName: 'INSERT' | 'MODIFY' | 'REMOVE';
  keys: ItemKey;
  oldImage?: Item;
  newImage?: Item;
}

/** What the indexer needs; the entry points pass the engine's metrics and logger in. */
export interface IndexerDeps {
  search: Pick<SearchIndex, 'upsert'>;
  clock: Clock;
  metrics: { emit(name: 'IndexLagSeconds', value: number): void };
  logger: {
    warn(message: string, data?: Record<string, unknown>): void;
    error(message: string, data?: Record<string, unknown>): void;
  };
}

export interface IndexFailure<T> {
  record: T;
  error: unknown;
}

export interface IndexChangesResult<T> {
  /** Documents the index took, or already held at the same or a newer version. */
  indexed: number;
  /** Records to deliver again: corrupt items and rejected writes. */
  failures: IndexFailure<T>[];
}

interface Candidate<T> {
  record: T;
  doc: ArtifactIndexDoc;
  /** Write time of the oldest record this document covers. */
  writtenAtMs: number;
}

const MAX_LOGGED_FAILURES = 10;

function artifactKey(key: ItemKey): { tenantId: string; artifactId: string } | undefined {
  try {
    const parsed = parseItemKey(key);
    return parsed.type === 'artifact' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** True for a write to an artifact `META` item, the only change that reaches the index. */
export function isIndexable(record: Pick<TrackingChangeRecord, 'eventName' | 'keys'>): boolean {
  return record.eventName !== 'REMOVE' && artifactKey(record.keys) !== undefined;
}

function toDoc(record: TrackingChangeRecord): ArtifactIndexDoc {
  if (record.newImage === undefined) {
    throw new SpurError('INTERNAL', 'Artifact change record has no new image', { details: {} });
  }
  const artifact = decodeArtifact(record.newImage);
  const key = artifactKey(record.keys);
  // The document is routed by the image's tenant, so it must be the tenant of the key.
  if (artifact.tenantId !== key?.tenantId || artifact.id !== key.artifactId) {
    throw new SpurError('INTERNAL', 'Artifact image does not match its key', { details: {} });
  }
  return toIndexDoc(artifact);
}

const rejectionSchema = z.object({ failedIds: z.array(z.string()).min(1) });

/** The ids a bulk error names, or undefined when the call failed as a whole. */
function rejectedIds(error: unknown): Set<string> | undefined {
  const parsed = rejectionSchema.safeParse(isSpurError(error) ? error.details : undefined);
  return parsed.success ? new Set(parsed.data.failedIds) : undefined;
}

/** Identity, error name and code only: messages can carry payload text (REQ-CON-008). */
export function describeFailures(
  failures: readonly IndexFailure<TrackingChangeRecord>[],
): Record<string, unknown>[] {
  return failures.slice(0, MAX_LOGGED_FAILURES).map(({ record, error }) => ({
    ...artifactIdentity(record.keys),
    ...errorIdentity(error),
  }));
}

function artifactIdentity(key: ItemKey): { tenantId: string | null; artifactId: string | null } {
  const parsed = artifactKey(key);
  return { tenantId: parsed?.tenantId ?? null, artifactId: parsed?.artifactId ?? null };
}

export function errorIdentity(error: unknown): { errorName: string; code: string } {
  return {
    errorName: error instanceof Error ? error.name : typeof error,
    code: isSpurError(error) ? error.code : 'INTERNAL',
  };
}

/**
 * Indexes the artifact writes among `records` with one bulk call (section 7). Of several records
 * for one artifact only the newest version is sent, and the index applies `version` as external
 * version, so late and repeated records never regress it. `REMOVE` records (TTL expiry) are left
 * to the index lifecycle policy. A failure is returned with its record, never thrown.
 */
export async function indexChanges<T extends TrackingChangeRecord>(
  records: readonly T[],
  deps: IndexerDeps,
): Promise<IndexChangesResult<T>> {
  const failures: IndexFailure<T>[] = [];
  const newest = new Map<string, Candidate<T>>();
  for (const record of records) {
    if (!isIndexable(record)) continue;
    let doc: ArtifactIndexDoc;
    try {
      doc = toDoc(record);
    } catch (error) {
      failures.push({ record, error });
      continue;
    }
    // Every artifact write sets `updatedAt`, so it is the write time at both entry points.
    const writtenAtMs = Date.parse(doc.updatedAt);
    const seen = newest.get(record.keys.PK);
    const oldestMs = Math.min(writtenAtMs, seen?.writtenAtMs ?? writtenAtMs);
    if (seen !== undefined && seen.doc.version >= doc.version) seen.writtenAtMs = oldestMs;
    else newest.set(record.keys.PK, { record, doc, writtenAtMs: oldestMs });
  }

  let landed = [...newest.values()];
  if (landed.length > 0) {
    try {
      await deps.search.upsert(landed.map((c) => c.doc));
    } catch (error) {
      const rejected = rejectedIds(error);
      const failed = (c: Candidate<T>) => rejected === undefined || rejected.has(c.doc.id);
      failures.push(...landed.filter(failed).map(({ record }) => ({ record, error })));
      landed = landed.filter((c) => !failed(c));
    }
  }
  if (landed.length > 0) {
    const oldestMs = landed.reduce((min, c) => Math.min(min, c.writtenAtMs), Infinity);
    const lagMs = Math.max(0, deps.clock.now().getTime() - oldestMs);
    deps.metrics.emit('IndexLagSeconds', lagMs / 1000);
  }
  if (failures.length > 0) {
    deps.logger.warn('index records failed', {
      failed: failures.length,
      failures: describeFailures(failures),
    });
  }
  return { indexed: landed.length, failures };
}
