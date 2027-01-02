import { isSpurError, SpurError } from '@spur/domain';
import type { ConfigSnapshots, ScheduleStore, TrackingStore } from '@spur/ports';
import { z } from 'zod';
import { errorFields, type LogSink } from '../logging.ts';
import { SCHEDULES_STATE_NAMESPACE, syncSchedules } from './schedules.ts';

// WP-857 (SPEC-Q-1263): the tenants whose poll schedules may not match their configuration, so a
// sync that failed or was cut short is finished without waiting for the next publish.

/** No port lists tenants, so the pending ones are kept in one entry under no tenant. */
const NO_TENANT = '00000000-0000-0000-0000-000000000000';
const PENDING_KEY = 'pending';
const PENDING_ATTEMPTS = 10;

/** Tenant id to the snapshot version whose schedules are to be applied. */
const pendingSchema = z.record(z.string(), z.number().int().positive());
export type PendingSchedules = z.infer<typeof pendingSchema>;

type PendingStore = Pick<TrackingStore, 'getState' | 'putState'>;

async function read(tracking: PendingStore) {
  const entry = await tracking.getState(NO_TENANT, SCHEDULES_STATE_NAMESPACE, PENDING_KEY);
  if (entry === null) return { pending: {} as PendingSchedules, version: null };
  const parsed = pendingSchema.safeParse(entry.value);
  if (!parsed.success) throw new SpurError('INTERNAL', 'The pending schedules entry is malformed');
  return { pending: parsed.data, version: entry.version };
}

/** Replaces the entry with `change` of it; `undefined` means it is already as wanted. */
async function update(
  tracking: PendingStore,
  change: (pending: PendingSchedules) => PendingSchedules | undefined,
): Promise<void> {
  for (let attempt = 0; attempt < PENDING_ATTEMPTS; attempt++) {
    const { pending, version } = await read(tracking);
    const value = change(pending);
    if (value === undefined) return;
    try {
      await tracking.putState(
        NO_TENANT,
        { namespace: SCHEDULES_STATE_NAMESPACE, key: PENDING_KEY, value },
        version,
      );
      return;
    } catch (error) {
      if (!isSpurError(error) || error.code !== 'CONFLICT') throw error;
    }
  }
  throw new SpurError('CONFLICT', 'The pending schedules changed during every attempt');
}

/** The tenants with a sync to finish. */
export async function pendingSchedules(tracking: PendingStore): Promise<PendingSchedules> {
  return (await read(tracking)).pending;
}

/** Notes that the schedules of `version` are to be applied. Call it before the sync starts. */
export function markSchedulesPending(
  tracking: PendingStore,
  tenantId: string,
  version: number,
): Promise<void> {
  return update(tracking, (pending) =>
    (pending[tenantId] ?? 0) >= version ? undefined : { ...pending, [tenantId]: version },
  );
}

/** Notes that the schedules of `version` are applied; a newer pending version stays. */
export function clearSchedulesPending(
  tracking: PendingStore,
  tenantId: string,
  version: number,
): Promise<void> {
  return update(tracking, (pending) => {
    const { [tenantId]: marked, ...others } = pending;
    return marked === undefined || marked > version ? undefined : others;
  });
}

/** What housekeeping needs to finish syncs; only where the scheduler is shared (`aws`). */
export interface ScheduleRetry {
  schedules: ScheduleStore;
  tracking: PendingStore;
  configSnapshots: Pick<ConfigSnapshots, 'current'>;
}

export interface ScheduleRetryResult {
  synced: number;
  /** One error per tenant whose sync failed again; it stays pending. */
  errors: unknown[];
}

/** Applies the current schedules of each pending tenant. A failing tenant does not stop the rest. */
export async function retryPendingSchedules(
  { schedules, tracking, configSnapshots }: ScheduleRetry,
  log: LogSink,
): Promise<ScheduleRetryResult> {
  const result: ScheduleRetryResult = { synced: 0, errors: [] };
  for (const tenantId of Object.keys(await pendingSchedules(tracking))) {
    try {
      const config = await configSnapshots.current(tenantId);
      await syncSchedules({ schedules, tracking, log }, tenantId, config);
      await clearSchedulesPending(tracking, tenantId, config.version);
      result.synced += 1;
    } catch (error) {
      result.errors.push(error);
      log.error('housekeeping.schedules_failed', { tenantId, ...errorFields(error) });
    }
  }
  return result;
}
