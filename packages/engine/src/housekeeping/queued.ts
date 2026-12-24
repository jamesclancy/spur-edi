import { SpurError } from '@spur/domain';
import type { JobQueue, TrackingStore } from '@spur/ports';
import { z } from 'zod';
import type { LogSink } from '../logging.ts';
import { resendShards, SWEEP_SHARD_IDS } from './resend.ts';

/** GSI5 shards (section 7, `QUEUED#<0..15>`, CR-035). */
export const QUEUED_SHARD_IDS = SWEEP_SHARD_IDS;

/**
 * Age past which a `queued` item's job counts as lost (CR-035 Decision 1): 30 minutes under the
 * `aws` runtime, which passes no override. It must exceed the longest delay any sender puts on a
 * job (900 seconds, the SQS maximum that deliver backoff and the merge window use) plus the queue
 * age that already raises an alarm (oldest message over 5 minutes, section 16), so that a job that
 * is only late is never taken for lost; and stay short enough that a stranded item finishes within
 * the hour.
 */
export const STALE_QUEUED_SECONDS = 1800;

/** An override of `STALE_QUEUED_SECONDS`: a positive whole number of seconds. */
export const staleQueuedSecondsSchema = z.number().int().positive();

export interface QueuedSweepOptions {
  /** Lower than `STALE_QUEUED_SECONDS` for the local runner and tests only (CR-035 Decision 1). */
  staleQueuedSeconds?: number;
}

export interface QueuedSweepDeps {
  tracking: Pick<TrackingStore, 'listStaleQueued' | 'transitionStatus' | 'takeLease'>;
  queue: JobQueue;
  log?: LogSink;
}

export interface QueuedSweepResult {
  /** Items whose job this sweep sent again (and then moved back to `queued`). */
  resent: number;
  /** Listed items another writer took first (a second sweep, or the item's own job). */
  skipped: number;
  /** Listed items at a stage no queue serves; left `queued`, never sent, and logged. */
  unroutable: number;
}

/** Validates an age-limit override; anything but a positive integer is `CONFIG_INVALID`. */
export function parseStaleQueuedSeconds(value: unknown): number {
  const parsed = staleQueuedSecondsSchema.safeParse(value);
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', 'The queued age limit must be a positive integer', {
      details: { setting: 'staleQueuedSeconds' },
    });
  }
  return parsed.data;
}

/**
 * The queued safety net (CR-035, section 16 "Operations": lost job sends). Pages the 16 GSI5 shards
 * for `queued` items whose last write is older than `STALE_QUEUED_SECONDS`, across all tenants, and
 * handles each the way the stuck-lease sweep handles an expired lease (`resendShards`): route
 * (`queueOfStage`), claim (`takeLease` for `CLAIM_SECONDS`), send (delayed past the claim, batches of
 * at most 10), move (`processing -> queued` on the claim's version). It uses only status moves the
 * section 8 table already has, so nothing is processed twice:
 * - Two overlapping sweeps: the claim is one conditional write; the loser counts the item `skipped`.
 * - A job that was only late finds the sweep's live claim and is dropped as a duplicate, or, after
 *   the move, races the sweep's job for the lease on the same `queued` item; the stage runs once.
 * - A stale index read: the claim holds only while the item is still `queued` at the listed stage.
 * Wherever the sweep dies the item stays findable: before the claim it is still here; after the
 * claim and before the send it is `processing` in GSI3 for the stuck-lease sweep; after the send its
 * delayed job takes the lease once the claim has expired.
 *
 * This repairs a writer that died between its move to `queued` and its send (bulk retry, reprocess,
 * ingest, the stuck-lease sweep) and a job SQS lost (dead-letter queue, purge). A merge batch's file
 * waiting at `translated` for its flush is never listed (Q-294); a stage that requeues itself with a
 * delay refreshes `updatedAt`, so an item whose job chain is alive never reaches the age limit.
 * Items written before GSI5 existed carry no GSI5 keys and are found only after their next write
 * (CR-035 Decision 5).
 */
export async function sweepStaleQueued(
  deps: QueuedSweepDeps,
  now: Date,
  options: QueuedSweepOptions = {},
): Promise<QueuedSweepResult> {
  const age =
    options.staleQueuedSeconds === undefined
      ? STALE_QUEUED_SECONDS
      : parseStaleQueuedSeconds(options.staleQueuedSeconds);
  const before = new Date(now.getTime() - age * 1000).toISOString();
  const { tracking } = deps;
  const result: QueuedSweepResult = await resendShards(deps, {
    list: (shard, page) => tracking.listStaleQueued(shard, before, page),
    events: {
      unroutable: 'housekeeping.queued_unroutable',
      claimFailed: 'housekeeping.queued_claim_failed',
      sendFailed: 'housekeeping.queued_send_failed',
      moveFailed: 'housekeeping.queued_move_failed',
    },
  });
  deps.log?.info('housekeeping.queued_swept', { ...result });
  return result;
}
