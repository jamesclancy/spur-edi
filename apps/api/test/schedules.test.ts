import {
  createMemoryTrackingStore,
  MemoryConfigSnapshots,
  MemoryScheduleStore,
} from '@spur/adapters-local';
import { pendingSchedules, scheduleIdOf } from '@spur/engine';
import type { CompiledChannel, CompiledConfig } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import { scheduleSyncFor, syncingSnapshots } from '../src/sources/schedules.ts';
import { captureLogger } from './fakes.ts';

const TENANT = '01900000-0000-7000-8000-000000000001';
const CHANNEL = '01900000-0000-7000-8000-0000000000c1';
const clock = { now: () => new Date('2026-12-24T00:00:00.000Z') };

const channel = (scheduleCron?: string): CompiledChannel => ({
  id: CHANNEL,
  code: 'IN',
  name: 'In',
  direction: 'in',
  type: 'fake',
  settings: {},
  ...(scheduleCron === undefined ? {} : { scheduleCron }),
  timezone: 'UTC',
  archive: false,
});

const config = (channels: CompiledChannel[]): CompiledConfig => ({
  tenantId: TENANT,
  version: 0,
  checksum: '',
  builtAt: clock.now().toISOString(),
  alertRules: [],
  webhooks: [],
  routes: [],
  translationRules: [],
  grammars: [],
  mappingBundles: [],
  codeLists: [],
  envelopeProfiles: [],
  partners: [],
  partnerGroups: [],
  channels,
});

describe('the API schedule sync (WP-309c, Q-289)', () => {
  it('REQ-ARC-002 WP-309c AC6 is on under aws only', () => {
    const adapters = {
      schedules: new MemoryScheduleStore(),
      tracking: createMemoryTrackingStore({ clock }),
      clock,
    };
    expect(scheduleSyncFor('aws', adapters)).toEqual(adapters);
    expect(scheduleSyncFor('local', adapters)).toBeUndefined();
    expect(scheduleSyncFor('memory', adapters)).toBeUndefined();
  });

  it('REQ-CH-002 WP-309c AC5 each publish syncs the schedules of the published version', async () => {
    const schedules = new MemoryScheduleStore();
    const snapshots = syncingSnapshots(new MemoryConfigSnapshots(), {
      schedules,
      tracking: createMemoryTrackingStore({ clock }),
      clock,
    });
    expect(await snapshots.publish(TENANT, config([channel('*/5 * * * *')]))).toBe(1);
    expect(schedules.list()).toMatchObject([
      { id: scheduleIdOf(TENANT, CHANNEL), cron: '*/5 * * * *' },
    ]);
    expect(await snapshots.publish(TENANT, config([channel()]))).toBe(2);
    expect(schedules.list()).toEqual([]);
    expect((await snapshots.current(TENANT)).version).toBe(2);
  });

  it('REQ-CH-002 WP-309c AC5 a failed sync is logged and the publish still succeeds', async () => {
    const logger = captureLogger();
    const schedules = new MemoryScheduleStore();
    vi.spyOn(schedules, 'upsert').mockRejectedValue(new Error('scheduler down'));
    const snapshots = syncingSnapshots(
      new MemoryConfigSnapshots(),
      { schedules, tracking: createMemoryTrackingStore({ clock }), clock },
      logger,
    );
    expect(await snapshots.publish(TENANT, config([channel('*/5 * * * *')]))).toBe(1);
    expect(logger.lines).toEqual([
      {
        message: 'api.schedules_failed',
        data: {
          tenantId: TENANT,
          version: 1,
          failedChannels: 1,
          channelIds: [CHANNEL],
          errorCode: 'INTERNAL',
        },
      },
    ]);
  });

  it('REQ-CH-002 WP-857 AC1 a tenant is pending from before its sync until the sync succeeds', async () => {
    const tracking = createMemoryTrackingStore({ clock });
    const schedules = new MemoryScheduleStore();
    const duringSync: unknown[] = [];
    vi.spyOn(schedules, 'upsert').mockImplementationOnce(async () => {
      duringSync.push(await pendingSchedules(tracking));
      throw new Error('scheduler down');
    });
    const snapshots = syncingSnapshots(new MemoryConfigSnapshots(), { schedules, tracking, clock });
    await snapshots.publish(TENANT, config([channel('*/5 * * * *')]));
    const before = (await pendingSchedules(tracking))[TENANT];
    const noted = {
      [TENANT]: { [String(Object.keys(before ?? {})[0])]: clock.now().toISOString() },
    };
    expect(duringSync).toEqual([noted]);
    expect(await pendingSchedules(tracking)).toEqual(noted);
    // A newer sync that succeeds drops its own note only.
    await snapshots.publish(TENANT, config([channel('*/5 * * * *')]));
    expect(await pendingSchedules(tracking)).toEqual(noted);
  });

  it('REQ-CH-002 WP-857 AC1 a sync is noted before the publish, and a publish that fails stays noted', async () => {
    const tracking = createMemoryTrackingStore({ clock });
    const inner = new MemoryConfigSnapshots();
    const snapshots = syncingSnapshots(inner, {
      schedules: new MemoryScheduleStore(),
      tracking,
      clock,
    });
    let during: unknown;
    vi.spyOn(inner, 'publish').mockImplementationOnce(async () => {
      during = await pendingSchedules(tracking);
      throw new Error('store down');
    });
    await expect(snapshots.publish(TENANT, config([]))).rejects.toThrow('store down');
    expect(Object.keys(during as object)).toEqual([TENANT]);
    // Its pointer write may have taken effect, so housekeeping checks the tenant.
    expect(await pendingSchedules(tracking)).toEqual(during);
  });

  it('REQ-CH-002 WP-857 AC1 a sync still runs when the tenant cannot be noted as pending', async () => {
    const logger = captureLogger();
    const tracking = createMemoryTrackingStore({ clock });
    vi.spyOn(tracking, 'putState').mockRejectedValueOnce(new Error('table down'));
    const schedules = new MemoryScheduleStore();
    const snapshots = syncingSnapshots(
      new MemoryConfigSnapshots(),
      { schedules, tracking, clock },
      logger,
    );
    expect(await snapshots.publish(TENANT, config([channel('*/5 * * * *')]))).toBe(1);
    expect(schedules.list()).toHaveLength(1);
    expect(logger.lines.map((l) => l.message)).toContain('api.schedules_mark_failed');
  });
});
