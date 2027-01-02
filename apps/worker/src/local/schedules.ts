import { createMemoryTrackingStore } from '@spur/adapters-local';
import {
  errorFields,
  failedChannelFields,
  type LogSink,
  ScheduleSyncError,
  scheduleIdOf,
  syncSchedules,
} from '@spur/engine';
import type { AdapterSet } from '@spur/ports';

export interface LocalScheduleOptions {
  adapters: Pick<AdapterSet, 'schedules' | 'configSnapshots' | 'clock'>;
  tenants: readonly string[];
  log: LogSink;
  /** How often each tenant's snapshot version is checked. */
  syncMs: number;
}

export interface LocalSchedules {
  /** Stops following the snapshots and waits for a check in flight. */
  stop(): Promise<void>;
  /** Removes the schedules this worker added; call it after `stop`. A failure is logged. */
  remove(): Promise<void>;
}

/**
 * Keeps the runtime's node-cron schedules in step with each tenant's snapshot: once before it
 * returns, then every `syncMs` (Q-289 point 1, as amended). A check whose version is applied already
 * only reads the version pointer. A tenant whose sync fails is logged once per distinct failure and
 * tried again at the next check; the other tenants, and its other schedules, go on.
 *
 * The node-cron schedules live and die with this process, so the record of what was applied must
 * too: `syncSchedules` skips a version it has applied already, and under `local` the tracking table
 * outlives the process, so a restart would find the version applied and register nothing.
 */
export async function startLocalSchedules(options: LocalScheduleOptions): Promise<LocalSchedules> {
  const { adapters, tenants, log, syncMs } = options;
  const deps = {
    schedules: adapters.schedules,
    tracking: createMemoryTrackingStore({ clock: adapters.clock }),
    log,
  };
  const applied = new Map<string, number>();
  const failures = new Map<string, string>();
  const ids = new Set<string>();
  let stopped = false;

  const record = (tenantId: string, change: { upserted: string[]; removed: string[] }): void => {
    for (const channelId of change.upserted) ids.add(scheduleIdOf(tenantId, channelId));
    for (const channelId of change.removed) ids.delete(scheduleIdOf(tenantId, channelId));
  };
  const check = async (tenantId: string): Promise<void> => {
    let version: number | undefined;
    try {
      const config = await adapters.configSnapshots.current(tenantId);
      version = config.version;
      if (applied.get(tenantId) === version) {
        failures.delete(tenantId);
        return;
      }
      record(tenantId, await syncSchedules(deps, tenantId, config));
      applied.set(tenantId, version);
      failures.delete(tenantId);
    } catch (error) {
      // A sync that failed partway still counts: `remove` must undo what it added (WP-718).
      if (error instanceof ScheduleSyncError) record(tenantId, error.partial);
      // The fields of what failed, not of the wrapper.
      const fields = {
        ...failedChannelFields(error),
        ...errorFields(error instanceof ScheduleSyncError ? error.cause : error),
      };
      const failure = JSON.stringify([version, fields]);
      if (failures.get(tenantId) === failure) return;
      failures.set(tenantId, failure);
      log.warn('worker.schedules_failed', { tenantId, ...fields });
    }
  };
  const checkAll = async (): Promise<void> => {
    for (const tenantId of tenants) {
      if (stopped) return;
      await check(tenantId);
    }
  };

  await checkAll();
  let running: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  // Armed again only after a check, so checks never overlap.
  const arm = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = checkAll().finally(arm);
    }, syncMs);
    timer.unref();
  };
  arm();

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
    async remove() {
      for (const id of ids) {
        try {
          await adapters.schedules.remove(id);
        } catch (error) {
          log.warn('worker.schedule_remove_failed', { scheduleId: id, ...errorFields(error) });
        }
      }
    },
  };
}
