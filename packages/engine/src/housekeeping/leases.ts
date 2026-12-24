import type { JobQueue, TrackingStore } from '@spur/ports';
import type { LogSink } from '../logging.ts';
import { resendShards, SWEEP_SHARD_IDS } from './resend.ts';

export { CLAIM_SECONDS, queueOfStage, REQUEUE_DELAY_SECONDS } from './resend.ts';

/** GSI3 shards (section 7, `PROC#<0..15>`). */
export const LEASE_SHARD_IDS = SWEEP_SHARD_IDS;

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

/**
 * The stuck-lease sweep (REQ-ENG-005, section 7 GSI3, section 8 "Lease expired (crash recovery)").
 * Pages the 16 shards for `processing` items whose lease ended before `now`, across all tenants.
 * Each one is claimed, its job sent, and then moved back to `queued`; one job per item goes out at
 * its stage, in batches of at most 10 (REQ-ENG-009). The job takes its run from the artifact
 * (CR-031); a chunk artifact gets its chunk back (Q-259).
 *
 * Claim first, send second, move last (WP-311b, Q-286 point 2, `resendShards`), so that wherever
 * the sweep dies no item is outside GSI3 without a job:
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
 * lost sends (Q-257). An item left `queued` with no job (a writer that died between its move to
 * `queued` and its send, or a lost message) is the queued sweep's (`sweepStaleQueued`, CR-035).
 */
export async function sweepExpiredLeases(
  deps: LeaseSweepDeps,
  now: Date,
): Promise<LeaseSweepResult> {
  const before = now.toISOString();
  const { tracking } = deps;
  const counts = await resendShards(deps, {
    list: (shard, page) => tracking.listExpiredLeases(shard, before, page),
    events: {
      unroutable: 'housekeeping.lease_unroutable',
      claimFailed: 'housekeeping.lease_requeue_failed',
      sendFailed: 'housekeeping.lease_send_failed',
      moveFailed: 'housekeeping.lease_move_failed',
    },
  });
  const result: LeaseSweepResult = {
    requeued: counts.resent,
    skipped: counts.skipped,
    unroutable: counts.unroutable,
  };
  deps.log?.info('housekeeping.leases_swept', { ...result });
  return result;
}
