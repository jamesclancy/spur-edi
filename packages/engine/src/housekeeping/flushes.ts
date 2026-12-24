import type { Artifact, JobQueue, Run, TrackingStore } from '@spur/ports';
import { batchRefOf } from '../envelope/merge.ts';
import { flushDue, UNKNOWN_REASONS } from '../flush/overdue.ts';
import { errorFields, type LogSink } from '../logging.ts';
import { parseStaleQueuedSeconds, STALE_QUEUED_SECONDS } from './queued.ts';
import { type ResendCounts, type ResendEvents, resendItems, SWEEP_SHARD_IDS } from './resend.ts';

/** Items read per index page. */
const PAGE_LIMIT = 100;

const EVENTS: ResendEvents = {
  unroutable: 'housekeeping.flush_unroutable',
  claimFailed: 'housekeeping.flush_claim_failed',
  sendFailed: 'housekeeping.flush_send_failed',
  moveFailed: 'housekeeping.flush_move_failed',
};

export interface FlushSweepOptions {
  /** Lower than `STALE_QUEUED_SECONDS` for the local runner and tests only (CR-035 Decision 1). */
  staleQueuedSeconds?: number;
}

export interface FlushRepairDeps {
  tracking: Pick<
    TrackingStore,
    'getArtifact' | 'listEvents' | 'getMergeBatch' | 'getRun' | 'takeLease' | 'transitionStatus'
  >;
  queue: JobQueue;
  log?: LogSink;
}

export interface FlushSweepDeps extends FlushRepairDeps {
  tracking: FlushRepairDeps['tracking'] & Pick<TrackingStore, 'listStaleMergeFiles'>;
}

/** What `repairFlush` did with one file. */
export type FlushRepair = 'resent' | 'skipped' | 'notDue' | 'unknown';

export interface FlushSweepResult {
  /** Files whose flush job this sweep sent again (and then moved back to `queued`). */
  resent: number;
  /** Listed files that had moved on, or that another writer claimed first. */
  skipped: number;
  /** Files whose flush is not overdue yet, or must wait for their run (WP-306c). */
  notDue: number;
  /** Files with no `MERGE_BATCH` event, or whose batch or run does not exist; left and logged. */
  unknown: number;
}

/**
 * Repairs one merge batch file whose flush job may be lost (WP-306c). Reads the file again, its
 * `MERGE_BATCH` event, its batch and, for an open `per-run` batch, its run; applies `flushDue`; and
 * when the flush is overdue sends the flush job again through the claim, send and move steps the
 * other sweeps share (WP-311c): a conditional lease on the file `queued` at `translated`, a flush job
 * delayed past the claim, then `processing -> queued` on the claim's version. A flush job that
 * arrives at the same time wins or loses that lease cleanly, so the batch is flushed once
 * (REQ-ENG-003). Throws when a claim or a send fails; the file is left where a sweep finds it.
 */
export async function repairFlush(
  deps: FlushRepairDeps,
  file: Pick<Artifact, 'tenantId' | 'id'>,
  now: Date,
  options: FlushSweepOptions = {},
): Promise<FlushRepair> {
  const staleSeconds = staleSecondsOf(options);
  const { tracking } = deps;
  const { tenantId, id } = file;
  const current = await tracking.getArtifact(tenantId, id);
  if (current === null || current.status !== 'queued' || current.stage !== 'translated') {
    return 'skipped';
  }
  const ref = await batchRefOf(tracking, tenantId, id);
  const batch =
    ref === undefined
      ? undefined
      : await tracking.getMergeBatch(tenantId, ref.mergeKey, ref.batchId);
  let run: Run | null | undefined;
  if (ref?.policy === 'per-run' && batch?.status === 'open') {
    run = await tracking.getRun(tenantId, current.runId);
  }
  const verdict = flushDue({ file: current, ref, batch, run, now, staleSeconds });
  if (!verdict.due) {
    if (verdict.reason === 'not-waiting') return 'skipped';
    if (!UNKNOWN_REASONS.has(verdict.reason)) return 'notDue';
    deps.log?.warn('housekeeping.flush_unknown', {
      tenantId,
      artifactId: id,
      reason: verdict.reason,
      ...(ref === undefined ? {} : { batchId: ref.batchId }),
    });
    return 'unknown';
  }
  const counts: ResendCounts = { resent: 0, skipped: 0, unroutable: 0 };
  const [failure] = await resendItems(deps, EVENTS, [current], counts);
  if (failure !== undefined) throw failure;
  if (counts.resent > 0) {
    deps.log?.info('housekeeping.flush_resent', {
      tenantId,
      artifactId: id,
      batchId: ref?.batchId,
      batchStatus: batch?.status,
    });
    return 'resent';
  }
  return counts.unroutable > 0 ? 'unknown' : 'skipped';
}

/**
 * The lost-flush sweep (WP-306c, CR-035 Decision 3, section 16 "Operations": lost job sends). Pages
 * the 16 `MERGEQ#` shards of GSI5 (CR-036) for merge batch files whose last write is older than
 * `STALE_QUEUED_SECONDS`, across all tenants, and applies `repairFlush` to each. A page with a
 * failure is finished first; then the sweep throws its first error. An open `per-run` batch of a
 * long run is listed on every pass once it is old enough and is never sent a job: the run's own
 * completion check flushes it (CR-031).
 */
export async function sweepLostFlushes(
  deps: FlushSweepDeps,
  now: Date,
  options: FlushSweepOptions = {},
): Promise<FlushSweepResult> {
  const staleSeconds = staleSecondsOf(options);
  const before = new Date(now.getTime() - staleSeconds * 1000).toISOString();
  const result: FlushSweepResult = { resent: 0, skipped: 0, notDue: 0, unknown: 0 };
  for (const shard of SWEEP_SHARD_IDS) {
    let cursor: string | undefined;
    do {
      const page = await deps.tracking.listStaleMergeFiles(shard, before, {
        limit: PAGE_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      });
      const failures: unknown[] = [];
      for (const file of page.items) {
        try {
          result[await repairFlush(deps, file, now, { staleQueuedSeconds: staleSeconds })] += 1;
        } catch (error) {
          failures.push(error);
          deps.log?.error('housekeeping.flush_repair_failed', {
            ...errorFields(error),
            tenantId: file.tenantId,
            artifactId: file.id,
          });
        }
      }
      if (failures.length > 0) {
        deps.log?.info('housekeeping.flushes_swept', { ...result });
        throw failures[0];
      }
      cursor = page.cursor;
    } while (cursor !== undefined);
  }
  deps.log?.info('housekeeping.flushes_swept', { ...result });
  return result;
}

function staleSecondsOf(options: FlushSweepOptions): number {
  return options.staleQueuedSeconds === undefined
    ? STALE_QUEUED_SECONDS
    : parseStaleQueuedSeconds(options.staleQueuedSeconds);
}
