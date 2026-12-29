import {
  createMemoryTrackingStore,
  MemoryConfigSnapshots,
  MemoryScheduleStore,
} from '@spur/adapters-local';
import { scheduleIdOf } from '@spur/engine';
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
      { schedules, tracking: createMemoryTrackingStore({ clock }) },
      logger,
    );
    expect(await snapshots.publish(TENANT, config([channel('*/5 * * * *')]))).toBe(1);
    expect(logger.lines).toEqual([
      {
        message: 'api.schedules_failed',
        data: { tenantId: TENANT, version: 1, errorCode: 'INTERNAL' },
      },
    ]);
  });
});
