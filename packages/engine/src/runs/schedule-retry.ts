import { randomUUID } from 'node:crypto';
import { isSpurError, SpurError } from '@spur/domain';
import type { ConfigSnapshots, ScheduleStore, TrackingStore } from '@spur/ports';
import { z } from 'zod';
import { errorFields, type LogSink } from '../logging.ts';
import { failedChannelFields, SCHEDULES_STATE_NAMESPACE, syncSchedules } from './schedules.ts';

// WP-857 (Q-1263): the poll schedule syncs that have started and not been seen to succeed, so one that
// failed or was cut short is finished without waiting for the next publish.

/** No port lists tenants, so the pending syncs are kept in one entry under no tenant. */
const NO_TENANT = '00000000-0000-0000-0000-000000000000';
const PENDING_KEY = 'pending';
const PENDING_ATTEMPTS = 10;

/**
 * How long a sync may still be running after it started: the longest a Lambda function lives. Until
 * then housekeeping repairs the schedules but keeps the note, because the sync may yet fail.
 */
export const SCHEDULE_SYNC_MAX_MS = 15 * 60_000;

/**
 * Tenant id to its syncs: a sync id to the time it started. Each sync has a note of its own, so one
 * that succeeds does not hide an older one that is still writing (and may then fail).
 */
const pendingSchema = z.record(z.string(), z.record(z.string(), z.iso.datetime()));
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

/** The syncs to finish, by tenant. */
export async function pendingSchedules(tracking: PendingStore): Promise<PendingSchedules> {
  return (await read(tracking)).pending;
}

/** Notes a sync that is about to start and returns its id. Call it before the publish it follows. */
export async function markSchedulesPending(
  tracking: PendingStore,
  tenantId: string,
  now: Date,
): Promise<string> {
  const id = randomUUID();
  await update(tracking, (pending) => ({
    ...pending,
    [tenantId]: { ...pending[tenantId], [id]: now.toISOString() },
  }));
  return id;
}

/** Drops the notes of syncs that are done; the tenant's other syncs stay. */
export function clearSchedulesPending(
  tracking: PendingStore,
  tenantId: string,
  ids: readonly string[],
): Promise<void> {
  return update(tracking, (pending) => {
    const { [tenantId]: syncs, ...others } = pending;
    if (syncs === undefined || !ids.some((id) => id in syncs)) return undefined;
    const left = Object.entries(syncs).filter(([id]) => !ids.includes(id));
    return left.length === 0 ? others : { ...others, [tenantId]: Object.fromEntries(left) };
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

/**
 * Applies every current schedule of each tenant with a pending sync, whatever is on record: a sync
 * that stopped partway may have written over what a newer one recorded. A failing tenant does not
 * stop the rest.
 *
 * The pass notes its own sync, since it too can write over a newer one and then fail. That note
 * stands for the ones whose sync can no longer be running, so they are dropped, and a tenant that
 * keeps failing does not gather notes.
 */
export async function retryPendingSchedules(
  { schedules, tracking, configSnapshots }: ScheduleRetry,
  now: Date,
  log: LogSink,
): Promise<ScheduleRetryResult> {
  const result: ScheduleRetryResult = { synced: 0, errors: [] };
  const over = now.getTime() - SCHEDULE_SYNC_MAX_MS;
  for (const [tenantId, syncs] of Object.entries(await pendingSchedules(tracking))) {
    try {
      const own = await markSchedulesPending(tracking, tenantId, now);
      const ended = Object.keys(syncs).filter((id) => Date.parse(syncs[id] ?? '') <= over);
      await clearSchedulesPending(tracking, tenantId, ended);
      const config = await configSnapshots.current(tenantId).catch((error: unknown) => {
        // The tenant's first publish never finished, so there is nothing to apply.
        if (isSpurError(error) && error.code === 'NOT_FOUND') return null;
        throw error;
      });
      if (config === null) {
        await clearSchedulesPending(tracking, tenantId, [own]);
        continue;
      }
      const { applied } = await syncSchedules({ schedules, tracking, log }, tenantId, config, {
        reapply: true,
      });
      // A newer version was applied meanwhile; the next pass checks that one.
      if (!applied) continue;
      await clearSchedulesPending(tracking, tenantId, [own]);
      result.synced += 1;
    } catch (error) {
      result.errors.push(error);
      log.error('housekeeping.schedules_failed', {
        tenantId,
        ...failedChannelFields(error),
        ...errorFields(error),
      });
    }
  }
  return result;
}
