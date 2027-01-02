import { isSpurError } from '@spur/domain';
import { clearSchedulesPending, markSchedulesPending, syncSchedules } from '@spur/engine';
import type { BaseLogger } from '@spur/graphql';
import type { Clock, ConfigSnapshots, Runtime, ScheduleStore, TrackingStore } from '@spur/ports';

/** Where the API keeps the poll schedules in step with the snapshots it publishes (Q-289). */
export interface ScheduleSync {
  schedules: ScheduleStore;
  /** Holds the schedules applied last, so the next sync can remove stale ones. */
  tracking: Pick<TrackingStore, 'getState' | 'putState'>;
  clock: Clock;
}

/**
 * The API's schedule sync for a runtime (Q-289 point 2, decided): on under `aws`, where EventBridge
 * Scheduler is shared by every process; off under `local` and `memory`, where node-cron runs in the
 * worker and the worker syncs at start.
 */
export function scheduleSyncFor(
  runtime: Runtime,
  adapters: ScheduleSync,
): ScheduleSync | undefined {
  return runtime === 'aws'
    ? { schedules: adapters.schedules, tracking: adapters.tracking, clock: adapters.clock }
    : undefined;
}

/**
 * The snapshot store with each successful publish followed by a schedule sync of that tenant, so
 * every path that publishes (configuration changes and bundle imports) keeps the schedules in step.
 * A failed sync is logged and the publish still succeeds. The sync is noted as pending before the
 * publish and the note dropped once the sync succeeds, so housekeeping finishes one that failed or was
 * cut short (WP-857); `syncSchedules` is version-gated and safe to repeat.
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
      const failed = (message: string, error: unknown, version?: number) =>
        log.error(message, {
          tenantId,
          ...(version === undefined ? {} : { version }),
          errorCode: isSpurError(error) ? error.code : 'INTERNAL',
        });
      // A sync that cannot be noted may still work; only its retry is lost.
      const note = await markSchedulesPending(sync.tracking, tenantId, sync.clock.now()).catch(
        (error: unknown) => failed('api.schedules_mark_failed', error),
      );
      const done = async (): Promise<void> => {
        if (note !== undefined) await clearSchedulesPending(sync.tracking, tenantId, [note]);
      };
      let version: number;
      try {
        version = await snapshots.publish(tenantId, config);
      } catch (error) {
        // Nothing to sync. A note that stays only makes housekeeping check the tenant.
        await done().catch(() => undefined);
        throw error;
      }
      try {
        await syncSchedules({ schedules: sync.schedules, tracking: sync.tracking, log }, tenantId, {
          ...config,
          version,
        });
        await done();
      } catch (error) {
        failed('api.schedules_failed', error, version);
      }
      return version;
    },
  };
}
