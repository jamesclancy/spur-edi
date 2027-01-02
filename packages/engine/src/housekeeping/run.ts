import { SpurError } from '@spur/domain';
import type { Clock, JobQueue, TrackingStore } from '@spur/ports';
import { z } from 'zod';
import { type AckSweepOptions, sweepOverdueAcks } from '../acks/sweep.ts';
import { errorFields, type LogSink } from '../logging.ts';
import type { Metrics } from '../metrics.ts';
import { retryPendingSchedules, type ScheduleRetry } from '../runs/schedule-retry.ts';
import { sweepLostFlushes } from './flushes.ts';
import { sweepExpiredLeases } from './leases.ts';
import { sweepStaleQueued } from './queued.ts';

/** The two housekeeping passes of section 16 "Operations". */
export const HOUSEKEEPING_KINDS = ['every15m', 'daily'] as const;
export const housekeepingKindSchema = z.enum(HOUSEKEEPING_KINDS);
export type HousekeepingKind = z.infer<typeof housekeepingKindSchema>;

/** REQ-BLOB-003 default retention, in days. Per-tenant settings are out of scope (WP-311). */
export const DEFAULT_RETENTION_DAYS = { payloads: 90, metadata: 400 } as const;

const DAY_MS = 86_400_000;

/**
 * One count the daily pass logs, such as the objects or items past their retention that a lifecycle
 * rule has yet to remove. SPEC-Q-286: no port lists S3 objects, TTL items or indices yet, so the
 * runtime passes the probes it has; with none, the pass logs only the cut-offs.
 */
export interface RetentionProbe {
  /** Low-cardinality name for the log line, such as `s3.payloads`. */
  name: string;
  /** Which retention window the count is measured against. */
  window: keyof typeof DEFAULT_RETENTION_DAYS;
  count(cutoff: Date): Promise<number>;
}

export interface HousekeepingDeps {
  tracking: Pick<
    TrackingStore,
    | 'listExpiredLeases'
    | 'listStaleQueued'
    | 'listStaleMergeFiles'
    | 'getArtifact'
    | 'listEvents'
    | 'getMergeBatch'
    | 'getRun'
    | 'transitionStatus'
    | 'takeLease'
    | 'listAckDue'
    | 'updateAckState'
    | 'appendEvents'
  >;
  queue: JobQueue;
  clock: Clock;
  metrics: Metrics;
  log: LogSink;
  retentionProbes?: readonly RetentionProbe[];
  ackSweep?: AckSweepOptions;
  /**
   * Overrides `STALE_QUEUED_SECONDS` (CR-035 Decision 1). Set only by the local runner and tests;
   * the `aws` Lambda entry passes none.
   */
  staleQueuedSeconds?: number;
  /** Finishes poll schedule syncs that failed (WP-857); absent where no scheduler is shared. */
  scheduleRetry?: ScheduleRetry;
}

export interface Every15mResult {
  kind: 'every15m';
  requeued: number;
  skipped: number;
  unroutable: number;
  /** The queued safety net's counts (CR-035). */
  queuedResent: number;
  queuedSkipped: number;
  queuedUnroutable: number;
  /** The lost-flush sweep's counts (WP-306c). */
  flushResent: number;
  flushSkipped: number;
  flushNotDue: number;
  flushUnknown: number;
  overdue: number;
  /** Tenants whose pending poll schedules were applied, and those that failed again (WP-857). */
  schedulesSynced: number;
  schedulesFailed: number;
}

export interface DailyResult {
  kind: 'daily';
  cutoffs: Record<keyof typeof DEFAULT_RETENTION_DAYS, string>;
  counts: Record<string, number>;
  /** Probes that failed; their counts are missing. */
  failed: string[];
}

export type HousekeepingResult = Every15mResult | DailyResult;

/**
 * The `housekeeping` job (section 4 Lambda `housekeeping`, section 16 "Operations").
 * - `every15m`: the stuck-lease sweep, which also covers lost job sends (Q-257), then the queued
 *   safety net for items whose job was never sent or was lost (CR-035), then the lost-flush sweep
 *   for merge batches whose flush job was lost (WP-306c), then the overdue acknowledgement sweep
 *   (REQ-ACK-004), then the poll schedule syncs left pending (WP-857). Each runs even if another
 *   fails; the first error is thrown after all five.
 *   `QueuedResent` is emitted once per pass with the queued safety net's re-sent count.
 * - `daily`: retention counts, logged only. It deletes nothing: S3 lifecycle, DynamoDB TTL and the
 *   index lifecycle policy enforce retention (Q-257, REQ-BLOB-003).
 */
export async function runHousekeeping(
  deps: HousekeepingDeps,
  kind: HousekeepingKind,
): Promise<HousekeepingResult> {
  const parsed = housekeepingKindSchema.safeParse(kind);
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', 'Unknown housekeeping kind', { details: { kind } });
  }
  return parsed.data === 'every15m' ? every15m(deps) : daily(deps);
}

async function every15m(deps: HousekeepingDeps): Promise<Every15mResult> {
  const { tracking, queue, clock, metrics, log } = deps;
  const now = clock.now();
  const failures: unknown[] = [];
  const leases = await sweepExpiredLeases({ tracking, queue, log }, now).catch((error: unknown) => {
    failures.push(error);
    log.error('housekeeping.leases_failed', errorFields(error));
    return { requeued: 0, skipped: 0, unroutable: 0 };
  });
  const queued = await sweepStaleQueued(
    { tracking, queue, log },
    now,
    deps.staleQueuedSeconds === undefined ? {} : { staleQueuedSeconds: deps.staleQueuedSeconds },
  ).catch((error: unknown) => {
    failures.push(error);
    log.error('housekeeping.queued_failed', errorFields(error));
    return { resent: 0, skipped: 0, unroutable: 0 };
  });
  metrics.emit('QueuedResent', queued.resent);
  const flushes = await sweepLostFlushes(
    { tracking, queue, log },
    now,
    deps.staleQueuedSeconds === undefined ? {} : { staleQueuedSeconds: deps.staleQueuedSeconds },
  ).catch((error: unknown) => {
    failures.push(error);
    log.error('housekeeping.flushes_failed', errorFields(error));
    return { resent: 0, skipped: 0, notDue: 0, unknown: 0 };
  });
  const acks = await sweepOverdueAcks({ tracking, metrics, log }, now, deps.ackSweep).catch(
    (error: unknown) => {
      failures.push(error);
      log.error('housekeeping.acks_failed', errorFields(error));
      return { overdue: 0 };
    },
  );
  const schedules =
    deps.scheduleRetry === undefined
      ? { synced: 0, errors: [] }
      : await retryPendingSchedules(deps.scheduleRetry, now, log).catch((error: unknown) => {
          log.error('housekeeping.schedules_failed', errorFields(error));
          return { synced: 0, errors: [error] };
        });
  failures.push(...schedules.errors);
  const result: Every15mResult = {
    kind: 'every15m',
    ...leases,
    queuedResent: queued.resent,
    queuedSkipped: queued.skipped,
    queuedUnroutable: queued.unroutable,
    flushResent: flushes.resent,
    flushSkipped: flushes.skipped,
    flushNotDue: flushes.notDue,
    flushUnknown: flushes.unknown,
    ...acks,
    schedulesSynced: schedules.synced,
    schedulesFailed: schedules.errors.length,
  };
  log.info('housekeeping.done', { ...result, failed: failures.length });
  if (failures.length > 0) throw failures[0];
  return result;
}

async function daily(deps: HousekeepingDeps): Promise<DailyResult> {
  const { clock, log } = deps;
  const now = clock.now().getTime();
  const cutoff = (window: keyof typeof DEFAULT_RETENTION_DAYS): Date =>
    new Date(now - DEFAULT_RETENTION_DAYS[window] * DAY_MS);
  const cutoffs = {
    payloads: cutoff('payloads').toISOString(),
    metadata: cutoff('metadata').toISOString(),
  };
  const counts: Record<string, number> = {};
  const failed: string[] = [];
  for (const probe of deps.retentionProbes ?? []) {
    try {
      counts[probe.name] = await probe.count(cutoff(probe.window));
    } catch (error) {
      failed.push(probe.name);
      log.error('housekeeping.retention_probe_failed', {
        probe: probe.name,
        ...errorFields(error),
      });
    }
  }
  const result: DailyResult = { kind: 'daily', cutoffs, counts, failed };
  log.info('housekeeping.retention', { ...result });
  return result;
}
