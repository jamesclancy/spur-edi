import { isSpurError, SpurError } from '@spur/domain';
import type { AckDueShard, Artifact, TrackingStore } from '@spur/ports';
import { errorFields, type LogSink } from '../logging.ts';
import type { Metrics } from '../metrics.ts';

/** GSI2 shards (section 7, `ACKDUE#<yyyymmddhh>#<0..7>`). */
const ACK_DUE_SHARDS = 8;
const HOUR_MS = 3_600_000;
/** Items read per GSI2 page. */
const PAGE_LIMIT = 100;

/**
 * Hour buckets read before the current one. SPEC-Q-285: the spec names no start for the walk; three
 * days cover a sweep that was down for a long weekend, at 8 reads per hour bucket.
 */
export const ACK_SWEEP_LOOKBACK_HOURS = 72;

export interface AckSweepDeps {
  tracking: Pick<TrackingStore, 'listAckDue' | 'updateAckState' | 'appendEvents'>;
  metrics: Metrics;
  log?: LogSink;
}

export interface AckSweepOptions {
  /** Hour buckets before the current one; default `ACK_SWEEP_LOOKBACK_HOURS`. */
  lookbackHours?: number;
}

export interface AckSweepResult {
  /** Files marked `overdue` by this sweep. */
  overdue: number;
}

/**
 * The overdue sweep (REQ-ACK-004, section 7 GSI2). Walks the hour buckets up to `now` and the 8
 * shards of each with paging, across all tenants. An item with `ackState = expected` whose
 * `ackDueAt` has passed becomes `overdue` (CR-034), with an `ACK_OVERDUE` event and the `AckOverdue`
 * metric. The move is conditional on `expected`, so an acknowledgement that arrived meanwhile wins,
 * and a second sweep changes nothing: an overdue item has left GSI2. WP-311 schedules it.
 */
export async function sweepOverdueAcks(
  deps: AckSweepDeps,
  now: Date,
  options: AckSweepOptions = {},
): Promise<AckSweepResult> {
  const lookback = options.lookbackHours ?? ACK_SWEEP_LOOKBACK_HOURS;
  if (!Number.isInteger(lookback) || lookback < 0) {
    throw new SpurError('CONFIG_INVALID', 'The sweep lookback must be a whole number of hours', {
      details: { lookbackHours: lookback },
    });
  }
  const at = now.toISOString();
  const current = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  let overdue = 0;
  for (let hour = current - lookback * HOUR_MS; hour <= current; hour += HOUR_MS) {
    const bucket = bucketOf(hour);
    for (let shard = 0; shard < ACK_DUE_SHARDS; shard++) {
      let cursor: string | undefined;
      do {
        const page = await deps.tracking.listAckDue(bucket, shard as AckDueShard, {
          limit: PAGE_LIMIT,
          ...(cursor === undefined ? {} : { cursor }),
        });
        for (const item of page.items) {
          if (await markOverdue(deps, item, at)) overdue += 1;
        }
        cursor = page.cursor;
      } while (cursor !== undefined);
    }
  }
  if (overdue > 0) deps.metrics.emit('AckOverdue', overdue);
  deps.log?.info('acks.sweep_done', { overdue, buckets: lookback + 1 });
  return { overdue };
}

async function markOverdue(deps: AckSweepDeps, item: Artifact, at: string): Promise<boolean> {
  const { tenantId, id, ackDueAt } = item;
  if (item.ackState !== 'expected' || ackDueAt === undefined || ackDueAt > at) return false;
  try {
    await deps.tracking.updateAckState(tenantId, id, { from: ['expected'], to: 'overdue' });
  } catch (error) {
    // An acknowledgement arrived since the page was read: it wins.
    if (isSpurError(error) && error.code === 'CONFLICT') return false;
    throw error;
  }
  try {
    await deps.tracking.appendEvents(tenantId, id, [
      {
        at,
        level: 'warn',
        code: 'ACK_OVERDUE',
        message: 'No acknowledgement arrived before it was due',
        data: { ackDueAt },
      },
    ]);
  } catch (error) {
    // The state is written, so a later sweep would not repeat the event; log and go on.
    deps.log?.error('acks.overdue_event_lost', { ...errorFields(error), tenantId, artifactId: id });
  }
  return true;
}

/** `yyyymmddhh` of an hour, in UTC. */
function bucketOf(hour: number): string {
  return new Date(hour).toISOString().slice(0, 13).replace(/[-T]/g, '');
}
