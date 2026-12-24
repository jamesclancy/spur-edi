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
 * Lease the sweep takes on an expired item before it sends the item's job (WP-311b). The item
 * stays `processing`, and so in GSI3, until its job is out; if the sweep dies first, the claim runs
 * out and a later sweep finds the item again.
 */
export const CLAIM_SECONDS = 60;
/**
 * Delay of a re-sent job: past the claim, so that a job sent by a sweep that died before its move
 * finds the claim expired and takes the lease (REQ-ENG-003). Within the SQS maximum of 900.
 */
export const REQUEUE_DELAY_SECONDS = CLAIM_SECONDS + 1;

export interface LeaseSweepDeps {
  tracking: Pick<TrackingStore, 'listExpiredLeases' | 'transitionStatus' | 'takeLease'>;
  queue: JobQueue;
  log?: LogSink;
}

export interface LeaseSweepResult {
  /** Items whose job this sweep sent again (and then moved back to `queued`). */
  requeued: number;
  /** Expired items another writer took first (a second sweep, or a redelivered job). */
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
 * Each one is claimed, its job sent, and then moved back to `queued`; one job per item goes out at
 * its stage, in batches of at most 10 (REQ-ENG-009). The job takes its run from the artifact
 * (CR-031); a chunk artifact gets its chunk back (Q-259).
 *
 * Claim first, send second, move last (WP-311b, Q-286 point 2), so that wherever the sweep dies no
 * item is outside GSI3 without a job:
 * - The claim is `takeLease` for `CLAIM_SECONDS`: the item stays `processing` and in GSI3. Of two
 *   overlapping sweeps only one claim succeeds, and a redelivered job that took the lease first
 *   makes the claim fail. A sweep that dies before its send leaves the claim to run out, and the
 *   next sweep finds the item.
 * - The job goes out with a delay of `REQUEUE_DELAY_SECONDS`, past the claim. A sweep that dies
 *   after the send and before the move leaves the item `processing`; the job arrives after the claim
 *   has expired and takes the lease under REQ-ENG-003's expired-lease rule.
 * - The move `processing -> queued` is on the claim's version, so a writer that moved the item
 *   first wins and the item is left to it.
 * The delay adds at most `REQUEUE_DELAY_SECONDS` to crash recovery, against a 15-minute sweep.
 * A crash between a send and its parent's flip leaves the parent here, so this sweep also repairs
 * lost sends (Q-257).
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
      // The page's claimed items have all been sent or still hold their claim; stop at the first
      // bad page.
      if (failures.length > 0) throw failures[0];
      cursor = page.cursor;
    } while (cursor !== undefined);
  }
  deps.log?.info('housekeeping.leases_swept', { ...result });
  return result;
}

/**
 * Claims, sends and moves one page. A failure never stops the page half-way: an item whose claim
 * fails is skipped (still in GSI3 if it is still `processing`); every queue is tried, and the items
 * of a queue whose send fails keep their claim, so the next sweep finds them once it has run out.
 * The errors are returned for the caller to throw once the page is done.
 */
async function sweepPage(
  deps: LeaseSweepDeps,
  items: readonly Artifact[],
  result: LeaseSweepResult,
): Promise<unknown[]> {
  const failures: unknown[] = [];
  const byQueue = new Map<QueueName, Claimed[]>();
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
    let claimed: Claimed | null;
    try {
      claimed = await claim(deps, item);
    } catch (error) {
      failures.push(error);
      deps.log?.error('housekeeping.lease_requeue_failed', {
        ...errorFields(error),
        tenantId: item.tenantId,
        artifactId: item.id,
      });
      continue;
    }
    if (claimed === null) {
      result.skipped += 1;
      continue;
    }
    byQueue.set(queue, [...(byQueue.get(queue) ?? []), claimed]);
  }
  for (const [queue, claimed] of byQueue) {
    const sent = await send(deps, queue, claimed);
    result.requeued += sent.count;
    if (sent.failure !== undefined) failures.push(sent.failure.error);
  }
  return failures;
}

interface Claimed {
  /** The item as the claim left it: `processing`, leased for `CLAIM_SECONDS`. */
  artifact: Artifact;
  job: Job;
}

/**
 * Claims one expired item; null when another writer got there first. The claim succeeds only on an
 * expired lease or a `queued` item, and bumps the version by one. Any other version than the one read
 * plus one means another writer touched the item since the page was read (a second sweep that
 * already sent and moved it, or a job that queued it again), so a job may be on its way: the item
 * is skipped and keeps the claim, which stays in GSI3, so that if no job comes, the next sweep finds
 * it. Moving it back to `queued` instead could leave it outside GSI3 with no job.
 */
async function claim(deps: LeaseSweepDeps, item: Artifact): Promise<Claimed | null> {
  const { tenantId, id, stage, version } = item;
  const claimed = await deps.tracking.takeLease(tenantId, id, { stage }, CLAIM_SECONDS);
  if (claimed === null || claimed.version !== version + 1) return null;
  const traceparent = newTraceparent();
  const job: Job = chunkJobFor(claimed, traceparent) ?? {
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
 * Sends the jobs of one queue in batches of at most 10, delayed past the claim, and moves each sent
 * batch's items back to `queued`. If a batch fails, its items and the later ones are not moved: they
 * keep their claim, stay in GSI3 and the next sweep finds them once it has run out. The error is
 * returned.
 */
async function send(
  deps: LeaseSweepDeps,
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
      deps.log?.error('housekeeping.lease_send_failed', { ...errorFields(error), queue });
      return { count: start, failure: { error } };
    }
    for (const item of batch) await move(deps, item.artifact);
  }
  return { count: items.length };
}

/**
 * Moves a claimed item whose job is out back to `queued` (section 8 status table). If another
 * writer moved it first, or the move fails, the item is left: its job arrives after the claim has
 * expired and takes the lease either way.
 */
async function move(deps: LeaseSweepDeps, artifact: Artifact): Promise<void> {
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
    deps.log?.warn('housekeeping.lease_move_failed', {
      ...errorFields(error),
      tenantId,
      artifactId: id,
    });
  }
}
