import { isSpurError, type Stage } from '@spur/domain';
import type {
  Artifact,
  Job,
  JobQueue,
  QueueName,
  RunCounterShard,
  TrackingStore,
} from '@spur/ports';
import { MAX_JOB_BATCH } from '../jobs.ts';
import { errorFields, type LogSink } from '../logging.ts';
import { chunkJobFor } from '../receive/index.ts';
import { newTraceparent } from '../trace.ts';

/**
 * GSI3 shards (section 7, `PROC#<0..15>`), taken from the port's shard type: the check below fails
 * to compile if the list and `RunCounterShard` drift apart. A test also holds it to the store's
 * `LEASE_SHARDS`, which the engine cannot import at run time (it depends on ports only).
 */
export const LEASE_SHARD_IDS = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
] as const satisfies readonly RunCounterShard[];
const allShardsListed: [Exclude<RunCounterShard, (typeof LEASE_SHARD_IDS)[number]>] extends [never]
  ? true
  : false = true;
void allShardsListed;
/** Items read per GSI3 page. */
const PAGE_LIMIT = 100;
/**
 * Lease taken back on an item whose job could not be sent, so that it stays in GSI3 and the next
 * sweep finds it again once this lease has run out.
 */
const RELEASE_BACK_SECONDS = 1;

export interface LeaseSweepDeps {
  tracking: Pick<TrackingStore, 'listExpiredLeases' | 'transitionStatus' | 'takeLease'>;
  queue: JobQueue;
  log?: LogSink;
}

export interface LeaseSweepResult {
  /** Items moved back to `queued` and sent again by this sweep. */
  requeued: number;
  /** Expired items another writer moved first (a second sweep, or a redelivered job). */
  skipped: number;
  /** Expired items at a stage no queue serves; left `processing` and logged. */
  unroutable: number;
}

/** The queue that serves an artifact at its stage (section 8 stage table). */
export function queueOfStage({ kind, direction, stage }: Artifact): QueueName | undefined {
  // A merged outbound file waits at `translated` for its flush (WP-306b).
  if (kind === 'file' && direction === 'out' && stage === 'translated') return 'flush';
  const queues: Record<Stage, QueueName | undefined> = {
    received: 'process',
    parsed: 'process',
    translated: 'process',
    enveloped: 'deliver',
    sent: undefined,
  };
  return queues[stage];
}

/**
 * The stuck-lease sweep (REQ-ENG-005, section 7 GSI3, section 8 "Lease expired (crash recovery)").
 * Pages the 16 shards for `processing` items whose lease ended before `now`, across all tenants.
 * Each one moves `processing -> queued` on its version, and one job per item goes out at its stage,
 * in batches of at most 10 (REQ-ENG-009). The job takes its run from the artifact (CR-031); a chunk
 * artifact gets its chunk back (Q-259).
 *
 * The move is conditional on the version read, so of two overlapping sweeps only one re-sends an
 * item, and a redelivered job that took the lease meanwhile wins. A crash between a send and its
 * parent's flip leaves the parent here, so this sweep also repairs lost sends (Q-257).
 */
export async function sweepExpiredLeases(
  deps: LeaseSweepDeps,
  now: Date,
): Promise<LeaseSweepResult> {
  const before = now.toISOString();
  const result: LeaseSweepResult = { requeued: 0, skipped: 0, unroutable: 0 };
  for (const shard of LEASE_SHARD_IDS) {
    let cursor: string | undefined;
    do {
      const page = await deps.tracking.listExpiredLeases(shard, before, {
        limit: PAGE_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      });
      const failures = await sweepPage(deps, page.items, result);
      // The page's moved items have all been sent or leased again; stop at the first bad page.
      if (failures.length > 0) throw failures[0];
      cursor = page.cursor;
    } while (cursor !== undefined);
  }
  deps.log?.info('housekeeping.leases_swept', { ...result });
  return result;
}

/**
 * Moves and sends one page. A failure never stops the page half-way, so that no item is left
 * `queued` without a job: an item whose move fails is still `processing` and is skipped (the next
 * sweep finds it); every queue is tried, and the items of a queue whose send fails take a short
 * lease again. The errors are returned for the caller to throw once the page is done.
 */
async function sweepPage(
  deps: LeaseSweepDeps,
  items: readonly Artifact[],
  result: LeaseSweepResult,
): Promise<unknown[]> {
  const failures: unknown[] = [];
  const byQueue = new Map<QueueName, Requeued[]>();
  for (const item of items) {
    const queue = queueOfStage(item);
    if (queue === undefined) {
      result.unroutable += 1;
      deps.log?.warn('housekeeping.lease_unroutable', {
        tenantId: item.tenantId,
        artifactId: item.id,
        stage: item.stage,
      });
      continue;
    }
    let requeued: Requeued | null;
    try {
      requeued = await requeue(deps, item);
    } catch (error) {
      failures.push(error);
      deps.log?.error('housekeeping.lease_requeue_failed', {
        ...errorFields(error),
        tenantId: item.tenantId,
        artifactId: item.id,
      });
      continue;
    }
    if (requeued === null) {
      result.skipped += 1;
      continue;
    }
    byQueue.set(queue, [...(byQueue.get(queue) ?? []), requeued]);
  }
  for (const [queue, queued] of byQueue) {
    const sent = await send(deps, queue, queued);
    result.requeued += sent.count;
    if (sent.failure !== undefined) failures.push(sent.failure.error);
  }
  return failures;
}

interface Requeued {
  artifact: Artifact;
  job: Job;
}

/** Moves one expired item back to `queued`; null when another writer moved it first. */
async function requeue(deps: LeaseSweepDeps, item: Artifact): Promise<Requeued | null> {
  const { tenantId, id, version } = item;
  let queued: Artifact;
  try {
    queued = await deps.tracking.transitionStatus(tenantId, id, {
      from: 'processing',
      to: 'queued',
      expectVersion: version,
    });
  } catch (error) {
    if (isSpurError(error) && (error.code === 'CONFLICT' || error.code === 'ILLEGAL_TRANSITION')) {
      return null;
    }
    throw error;
  }
  const traceparent = newTraceparent();
  const job: Job = chunkJobFor(queued, traceparent) ?? {
    tenantId,
    artifactId: id,
    stage: queued.stage,
    attempt: 0,
    runId: queued.runId,
    traceparent,
  };
  return { artifact: queued, job };
}

interface SendResult {
  /** Jobs that went out. */
  count: number;
  /** Set when a batch failed; its items and the later ones took a short lease again. */
  failure?: { error: unknown };
}

/**
 * Sends the jobs of one queue in batches of at most 10. If a batch fails, its items and the later
 * ones take a short lease again, which puts them back in GSI3 for the next sweep, and the error is
 * returned. A crash of the sweep itself between the move and the send is not repaired (SPEC-Q-286).
 */
async function send(
  deps: LeaseSweepDeps,
  queue: QueueName,
  items: readonly Requeued[],
): Promise<SendResult> {
  for (let start = 0; start < items.length; start += MAX_JOB_BATCH) {
    const batch = items.slice(start, start + MAX_JOB_BATCH);
    try {
      await deps.queue.send(
        queue,
        batch.map((i) => i.job),
      );
    } catch (error) {
      deps.log?.error('housekeeping.lease_send_failed', { ...errorFields(error), queue });
      await leaseAgain(deps, items.slice(start));
      return { count: start, failure: { error } };
    }
  }
  return { count: items.length };
}

async function leaseAgain(deps: LeaseSweepDeps, items: readonly Requeued[]): Promise<void> {
  for (const { artifact } of items) {
    const { tenantId, id, stage } = artifact;
    try {
      await deps.tracking.takeLease(tenantId, id, { stage }, RELEASE_BACK_SECONDS);
    } catch (error) {
      deps.log?.error('housekeeping.lease_not_restored', {
        ...errorFields(error),
        tenantId,
        artifactId: id,
      });
    }
  }
}
