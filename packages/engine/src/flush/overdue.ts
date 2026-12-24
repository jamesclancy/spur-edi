import type { Artifact, MergeBatch, Run } from '@spur/ports';
import type { MergeBatchRef } from '../envelope/merge.ts';

// When a merge batch's flush is overdue (WP-306c, CR-035 Decision 3). A batch's file waits `queued`
// at `translated`, `counted: false`, for the one flush job its batch was promised: the delayed job a
// `window` batch sends when it opens, or the job a `per-run` batch's run sends from its completion
// check before `completeRun` (WP-306b, CR-031). If that message is lost, nothing else flushes the
// batch, so the lost-flush sweep re-sends the job, but only once it is sure the job is lost and the
// batch may close: a flush sent early would close an open `per-run` batch before its run ends.

/** Why a waiting file's flush is not re-sent. */
export type FlushNotDueReason =
  /** The file is no longer `queued` at `translated`: its flush has run or is running. */
  | 'not-waiting'
  /** Its last write is newer than the age limit: a job chain (a re-delay, a hold) is alive. */
  | 'fresh'
  /** An open `window` batch whose `flushAt` plus the age limit is still ahead. */
  | 'window-open'
  /** An open `per-run` batch whose run is still `running`: its own completion check flushes it. */
  | 'run-running'
  /** An open `per-run` batch whose run ended less than the age limit ago. */
  | 'run-recent'
  /** The file has no `MERGE_BATCH` event. */
  | 'no-batch-event'
  /** The batch the file names does not exist. */
  | 'no-batch'
  /** The run of an open `per-run` batch does not exist. */
  | 'no-run'
  /** An open `window` batch without a `flushAt` (SPEC-Q-303). */
  | 'no-flush-at';

/** Reasons that mean the file's records are incomplete: counted `unknown` and logged. */
export const UNKNOWN_REASONS: ReadonlySet<FlushNotDueReason> = new Set([
  'no-batch-event',
  'no-batch',
  'no-run',
  'no-flush-at',
]);

export type FlushDue = { due: true } | { due: false; reason: FlushNotDueReason };

export interface FlushDueInput {
  /** The batch's file, as last read. */
  file: Pick<Artifact, 'status' | 'stage' | 'updatedAt'>;
  /** From the file's `MERGE_BATCH` event; undefined when it has none. */
  ref: Pick<MergeBatchRef, 'policy'> | undefined;
  /** Null when the batch does not exist. */
  batch: Pick<MergeBatch, 'status' | 'flushAt'> | null | undefined;
  /** The file's run; read only for an open `per-run` batch. Null when it does not exist. */
  run?: Pick<Run, 'status' | 'endedAt'> | null | undefined;
  now: Date;
  /** The age limit, `STALE_QUEUED_SECONDS` or its local override. */
  staleSeconds: number;
}

/**
 * Whether a waiting batch file's flush job counts as lost and may be sent again. The file must be
 * `queued` at `translated` and its last write older than the age limit, and then:
 * - its batch is `flushing` or `flushed`: a flush started, its job was lost, and no member can
 *   join a closed batch;
 * - its batch is `open` under `window` and `now` is at least `flushAt` plus the age limit;
 * - its batch is `open` under `per-run` and its run is `ok` or `error`, ended at least the age
 *   limit ago: the completion check sent the job before `completeRun`, so that job was lost. The
 *   file's own `updatedAt` dates from the batch's opening, so the run's end is what keeps a
 *   completion flush still in flight from being sent twice.
 * An open `per-run` batch whose run is `running` is never due, whatever its age or counts: only the
 * run's completion check knows that the run can add no document (CR-031).
 */
export function flushDue(input: FlushDueInput): FlushDue {
  const { file, ref, batch, run, now, staleSeconds } = input;
  const no = (reason: FlushNotDueReason): FlushDue => ({ due: false, reason });
  if (file.status !== 'queued' || file.stage !== 'translated') return no('not-waiting');
  const cutoff = now.getTime() - staleSeconds * 1000;
  if (!(Date.parse(file.updatedAt) < cutoff)) return no('fresh');
  if (ref === undefined) return no('no-batch-event');
  if (batch === null || batch === undefined) return no('no-batch');
  if (batch.status !== 'open') return { due: true };
  if (ref.policy === 'window') {
    const flushAt = Date.parse(batch.flushAt ?? '');
    if (Number.isNaN(flushAt)) return no('no-flush-at');
    return flushAt <= cutoff ? { due: true } : no('window-open');
  }
  if (run === null || run === undefined) return no('no-run');
  if (run.status === 'running') return no('run-running');
  const endedAt = Date.parse(run.endedAt ?? '');
  return endedAt <= cutoff ? { due: true } : no('run-recent');
}
