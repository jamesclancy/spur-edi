import { isSpurError } from '@spur/domain';
import { clearSchedulesPending, markSchedulesPending, syncSchedules } from '@spur/engine';
import type { BaseLogger } from '@spur/graphql';
import type { ConfigSnapshots, Runtime, ScheduleStore, TrackingStore } from '@spur/ports';

/** Where the API keeps the poll schedules in step with the snapshots it publishes (Q-289). */
export interface ScheduleSync {
  schedules: ScheduleStore;
  /** Holds the schedules applied last, so the next sync can remove stale ones. */
  tracking: Pick<TrackingStore, 'getState' | 'putState'>;
}

/**
 * The API's schedule sync for a runtime (Q-289 point 2, decided): on under `aws`, where EventBridge
 * Scheduler is shared by every process; off under `local` and `memory`, where node-cron runs in the
 * worker and the worker syncs at start.
 */
export function scheduleSyncFor(
  runtime: Runtime,
  adapters: { schedules: ScheduleStore; tracking: ScheduleSync['tracking'] },
): ScheduleSync | undefined {
  return runtime === 'aws'
    ? { schedules: adapters.schedules, tracking: adapters.tracking }
    : undefined;
}

/**
 * The snapshot store with each successful publish followed by a schedule sync of that tenant, so
 * every path that publishes (configuration changes and bundle imports) keeps the schedules in step.
 * A failed sync is logged and the publish still succeeds. The tenant is noted as pending before the
 * sync and cleared after it, so housekeeping finishes one that failed or was cut short (WP-857);
 * `syncSchedules` is version-gated and safe to repeat.
 */
export function syncingSnapshots(
  snapshots: ConfigSnapshots,
  sync: ScheduleSync,
  logger?: BaseLogger,
): ConfigSnapshots {
  const log: BaseLogger = logger ?? { info() {}, warn() {}, error() {} };
  return {
    current: (tenantId) => snapshots.current(tenantId),
    async publish(tenantId, config) {
      const version = await snapshots.publish(tenantId, config);
      const errorCode = (error: unknown) => (isSpurError(error) ? error.code : 'INTERNAL');
      try {
        await markSchedulesPending(sync.tracking, tenantId, version);
      } catch (error) {
        // The sync may still work; only its retry is lost.
        log.error('api.schedules_mark_failed', { tenantId, version, errorCode: errorCode(error) });
      }
      try {
        await syncSchedules({ schedules: sync.schedules, tracking: sync.tracking, log }, tenantId, {
          ...config,
          version,
        });
        await clearSchedulesPending(sync.tracking, tenantId, version);
      } catch (error) {
        log.error('api.schedules_failed', {
          tenantId,
          version,
          errorCode: errorCode(error),
        });
      }
      return version;
    },
  };
}
