import { type DocumentJob, isSpurError, type Stage } from '@spur/domain';
import type {
  Artifact,
  JobQueue,
  KeyPage,
  KeyPageRequest,
  QueueName,
  RunCounterShard,
  TrackingStore,
} from '@spur/ports';
import { MAX_JOB_BATCH } from '../jobs.ts';
import { errorFields, type LogSink } from '../logging.ts';
import { chunkJobFor } from '../receive/index.ts';
import { newTraceparent } from '../trace.ts';

// Claim, send, move (WP-311b, Q-286 point 2): the steps the stuck-lease sweep (GSI3) and the queued
// safety net (GSI5, CR-035) share, and the lost-flush sweep (GSI5 `MERGEQ#`, CR-036, WP-306c), so
// that wherever a sweep dies no item is left without a job.

/**
 * The 16 shards of GSI3 (`PROC#<0..15>`) and GSI5 (`QUEUED#<0..15>`), taken from the port's shard
 * type: the check below fails to compile if the list and `RunCounterShard` drift apart. A test also
 * holds it to the store's `LEASE_SHARDS` and `QUEUED_SHARDS`, which the engine cannot import at run
 * time (it depends on ports only).
 */
export const SWEEP_SHARD_IDS = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
] as const satisfies readonly RunCounterShard[];
const allShardsListed: [Exclude<RunCounterShard, (typeof SWEEP_SHARD_IDS)[number]>] extends [never]
  ? true
  : false = true;
void allShardsListed;
/** Items read per index page. */
const PAGE_LIMIT = 100;
/**
 * Lease a sweep takes on an item before it sends the item's job (WP-311b). The item stays
 * `processing`, and so in GSI3, until its job is out; if the sweep dies first, the claim runs out
 * and the stuck-lease sweep finds the item again.
 */
export const CLAIM_SECONDS = 60;
/**
 * Delay of a re-sent job: past the claim, so that a job sent by a sweep that died before its move
 * finds the claim expired and takes the lease (REQ-ENG-003). Within the SQS maximum of 900.
 */
export const REQUEUE_DELAY_SECONDS = CLAIM_SECONDS + 1;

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

export interface ResendDeps {
  tracking: Pick<TrackingStore, 'transitionStatus' | 'takeLease'>;
  queue: JobQueue;
  log?: LogSink;
}

export interface ResendCounts {
  /** Items whose job the sweep sent again (and then moved back to `queued`). */
  resent: number;
  /** Items another writer took first (a second sweep, or a job). */
  skipped: number;
  /** Items at a stage no queue serves; left as they are and logged. */
  unroutable: number;
}

/** One sweep's index read and its log event names. */
export interface ResendSweep {
  /** Reads one page of one shard. */
  list(shard: RunCounterShard, page: KeyPageRequest): Promise<KeyPage<Artifact>>;
  /** The sweep's own log event names. */
  events: ResendEvents;
}

export interface ResendEvents {
  unroutable: string;
  claimFailed: string;
  sendFailed: string;
  moveFailed: string;
}

/**
 * Pages the 16 shards of one index, and claims, sends and moves each listed item. Stops at the
 * first page with a failure, once that page is done, and throws its first error: the page's claimed
 * items have all been sent or still hold their claim.
 */
export async function resendShards(deps: ResendDeps, sweep: ResendSweep): Promise<ResendCounts> {
  const counts: ResendCounts = { resent: 0, skipped: 0, unroutable: 0 };
  for (const shard of SWEEP_SHARD_IDS) {
    let cursor: string | undefined;
    do {
      const page = await sweep.list(shard, {
        limit: PAGE_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      });
      const failures = await resendItems(deps, sweep.events, page.items, counts);
      if (failures.length > 0) throw failures[0];
      cursor = page.cursor;
    } while (cursor !== undefined);
  }
  return counts;
}

/**
 * Claims, sends and moves a list of items, such as one page, adding to `counts`. A failure never
 * stops the list half-way: an item whose claim fails is skipped (it is still where its index lists
 * it); every queue is tried, and the items of a queue whose send fails keep their claim, so the
 * stuck-lease sweep finds them once it has run out. The errors are returned for the caller to throw
 * once the list is done. The lost-flush sweep (WP-306c) calls it with one file at a time.
 */
export async function resendItems(
  deps: ResendDeps,
  events: ResendEvents,
  items: readonly Artifact[],
  counts: ResendCounts,
): Promise<unknown[]> {
  const failures: unknown[] = [];
  const byQueue = new Map<QueueName, Claimed[]>();
  for (const item of items) {
    const queue = queueOfStage(item);
    if (queue === undefined) {
      counts.unroutable += 1;
      deps.log?.warn(events.unroutable, {
        tenantId: item.tenantId,
        artifactId: item.id,
        stage: item.stage,
      });
      continue;
    }
    let claimed: Claimed | null;
    try {
      claimed = await claim(deps, item);
    } catch (error) {
      failures.push(error);
      deps.log?.error(events.claimFailed, {
        ...errorFields(error),
        tenantId: item.tenantId,
        artifactId: item.id,
      });
      continue;
    }
    if (claimed === null) {
      counts.skipped += 1;
      continue;
    }
    byQueue.set(queue, [...(byQueue.get(queue) ?? []), claimed]);
  }
  for (const [queue, claimed] of byQueue) {
    const sent = await send(deps, events, queue, claimed);
    counts.resent += sent.count;
    if (sent.failure !== undefined) failures.push(sent.failure.error);
  }
  return failures;
}

interface Claimed {
  /** The item as the claim left it: `processing`, leased for `CLAIM_SECONDS`. */
  artifact: Artifact;
  job: DocumentJob;
}

/**
 * Claims one listed item; null when another writer got there first. The claim succeeds only on a
 * `queued` item or an expired lease, at the listed stage, and bumps the version by one. Any other
 * version than the one read plus one means another writer touched the item since the page was read
 * (a second sweep that already sent and moved it, or a job that queued it again), so a job may be
 * on its way: the item is skipped and keeps the claim, which stays in GSI3, so that if no job comes,
 * the stuck-lease sweep finds it. Moving it back to `queued` instead could leave it with no job.
 */
async function claim(deps: ResendDeps, item: Artifact): Promise<Claimed | null> {
  const { tenantId, id, stage, version } = item;
  const claimed = await deps.tracking.takeLease(tenantId, id, { stage }, CLAIM_SECONDS);
  if (claimed === null || claimed.version !== version + 1) return null;
  const traceparent = newTraceparent();
  const job: DocumentJob = chunkJobFor(claimed, traceparent) ?? {
    tenantId,
    artifactId: id,
    stage: claimed.stage,
    attempt: 0,
    runId: claimed.runId,
    traceparent,
  };
  return { artifact: claimed, job };
}

interface SendResult {
  /** Jobs that went out. */
  count: number;
  /** Set when a batch failed; its items and the later ones kept their claim. */
  failure?: { error: unknown };
}

/**
 * Sends the jobs of one queue in batches of at most 10 (REQ-ENG-009), delayed past the claim, and
 * moves each sent batch's items back to `queued`. If a batch fails, its items and the later ones
 * are not moved: they keep their claim, stay `processing` in GSI3, and the stuck-lease sweep finds
 * them once it has run out. The error is returned.
 */
async function send(
  deps: ResendDeps,
  events: ResendEvents,
  queue: QueueName,
  items: readonly Claimed[],
): Promise<SendResult> {
  for (let start = 0; start < items.length; start += MAX_JOB_BATCH) {
    const batch = items.slice(start, start + MAX_JOB_BATCH);
    try {
      await deps.queue.send(
        queue,
        batch.map((i) => i.job),
        { delaySeconds: REQUEUE_DELAY_SECONDS },
      );
    } catch (error) {
      deps.log?.error(events.sendFailed, { ...errorFields(error), queue });
      return { count: start, failure: { error } };
    }
    for (const item of batch) await move(deps, events, item.artifact);
  }
  return { count: items.length };
}

/**
 * Moves a claimed item whose job is out back to `queued` (section 8 status table, "lease expired").
 * If another writer moved it first, or the move fails, the item is left: its job arrives after the
 * claim has expired and takes the lease either way.
 */
async function move(deps: ResendDeps, events: ResendEvents, artifact: Artifact): Promise<void> {
  const { tenantId, id, version } = artifact;
  try {
    await deps.tracking.transitionStatus(tenantId, id, {
      from: 'processing',
      to: 'queued',
      expectVersion: version,
    });
  } catch (error) {
    if (isSpurError(error) && (error.code === 'CONFLICT' || error.code === 'ILLEGAL_TRANSITION')) {
      return;
    }
    deps.log?.warn(events.moveFailed, {
      ...errorFields(error),
      tenantId,
      artifactId: id,
    });
  }
}
