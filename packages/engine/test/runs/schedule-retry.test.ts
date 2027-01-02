// WP-857: a schedule sync that failed or was cut short is finished by housekeeping.
import { createMemoryTrackingStore, MemoryScheduleStore } from '@spur/adapters-local';
import type { CompiledChannel, CompiledConfig } from '@spur/ports';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearSchedulesPending,
  markSchedulesPending,
  pendingSchedules,
  runHousekeeping,
  type ScheduleRetry,
  scheduleIdOf,
  syncSchedules,
} from '../../src/index.ts';
import { createWorld, type World } from '../framework/support.ts';
import { housekeepingDeps } from '../housekeeping/support.ts';

const A = '01900000-0000-7000-8000-00000000000a';
const B = '01900000-0000-7000-8000-00000000000b';
const CHANNEL = '01900000-0000-7000-8000-0000000000c1';

const config = (tenantId: string, version: number, scheduleCron?: string): CompiledConfig => {
  const channel: CompiledChannel = {
    id: CHANNEL,
    code: 'IN',
    name: 'In',
    direction: 'in',
    type: 'fake',
    settings: {},
    ...(scheduleCron === undefined ? {} : { scheduleCron }),
    timezone: 'UTC',
    archive: false,
  };
  return {
    tenantId,
    version,
    checksum: '',
    builtAt: '2027-01-02T00:00:00.000Z',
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
    channels: [channel],
  };
};

describe('the pending schedule syncs', () => {
  const clock = { now: () => new Date('2027-01-02T00:00:00.000Z') };

  it('REQ-CH-002 WP-857 AC1 a newer version stays pending when an older one is cleared', async () => {
    const tracking = createMemoryTrackingStore({ clock });
    await markSchedulesPending(tracking, A, 5);
    await markSchedulesPending(tracking, A, 6);
    await markSchedulesPending(tracking, A, 5);
    await clearSchedulesPending(tracking, A, 5);
    expect(await pendingSchedules(tracking)).toEqual({ [A]: 6 });
    await clearSchedulesPending(tracking, A, 6);
    expect(await pendingSchedules(tracking)).toEqual({});
  });

  it('REQ-CH-002 WP-857 AC1 parallel publishes of several tenants are all kept', async () => {
    const tracking = createMemoryTrackingStore({ clock });
    const tenants = [1, 2, 3, 4, 5].map((n) => `01900000-0000-7000-8000-00000000010${n}`);
    await Promise.all(tenants.map((t) => markSchedulesPending(tracking, t, 1)));
    expect(Object.keys(await pendingSchedules(tracking)).sort()).toEqual(tenants);
  });
});

describe('housekeeping finishes pending schedule syncs', () => {
  let world: World;
  let schedules: MemoryScheduleStore;
  let current: Map<string, CompiledConfig>;
  let scheduleRetry: ScheduleRetry;
  beforeEach(async () => {
    world = await createWorld();
    schedules = new MemoryScheduleStore();
    current = new Map();
    scheduleRetry = {
      schedules,
      tracking: world.adapters.tracking,
      configSnapshots: {
        current: async (tenantId) => {
          const found = current.get(tenantId);
          if (found === undefined) throw new Error('snapshot down');
          return found;
        },
      },
    };
  });
  const run = () => runHousekeeping(housekeepingDeps(world, [], { scheduleRetry }), 'every15m');

  it('REQ-CH-002 WP-857 AC2 the current version of a pending tenant is applied and cleared', async () => {
    const { tracking } = world.adapters;
    await markSchedulesPending(tracking, A, 1);
    current.set(A, config(A, 2, '*/5 * * * *'));
    expect(await run()).toMatchObject({ schedulesSynced: 1, schedulesFailed: 0 });
    expect(schedules.list()).toMatchObject([{ id: scheduleIdOf(A, CHANNEL), cron: '*/5 * * * *' }]);
    expect(await pendingSchedules(tracking)).toEqual({});
    expect(await run()).toMatchObject({ schedulesSynced: 0, schedulesFailed: 0 });
  });

  it('REQ-CH-002 WP-857 AC2 a removal that failed is finished too', async () => {
    const { tracking } = world.adapters;
    const deps = { schedules, tracking, log: world.deps.log };
    await syncSchedules(deps, A, config(A, 1, '*/5 * * * *'));
    await markSchedulesPending(tracking, A, 2);
    current.set(A, config(A, 2));
    await run();
    expect(schedules.list()).toEqual([]);
  });

  it('REQ-CH-002 WP-857 AC3 one failing tenant stays pending, the others sync and the pass fails', async () => {
    const { tracking } = world.adapters;
    await markSchedulesPending(tracking, A, 1);
    await markSchedulesPending(tracking, B, 1);
    current.set(B, config(B, 1, '0 * * * *'));
    await expect(run()).rejects.toThrow('snapshot down');
    expect(schedules.list()).toMatchObject([{ id: scheduleIdOf(B, CHANNEL) }]);
    expect(await pendingSchedules(tracking)).toEqual({ [A]: 1 });
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'housekeeping.schedules_failed', tenantId: A }),
    );
    expect(world.lines).toContainEqual(
      expect.objectContaining({
        message: 'housekeeping.done',
        schedulesSynced: 1,
        schedulesFailed: 1,
      }),
    );
  });

  it('REQ-CH-002 WP-857 AC3 a snapshot older than the pending version leaves it pending', async () => {
    const { tracking } = world.adapters;
    await markSchedulesPending(tracking, A, 3);
    current.set(A, config(A, 2, '0 * * * *'));
    await run();
    expect(await pendingSchedules(tracking)).toEqual({ [A]: 3 });
  });

  it('REQ-ARC-002 WP-857 AC4 without a shared scheduler the pass leaves pending syncs alone', async () => {
    const { tracking } = world.adapters;
    await markSchedulesPending(tracking, A, 1);
    expect(await runHousekeeping(housekeepingDeps(world), 'every15m')).toMatchObject({
      schedulesSynced: 0,
      schedulesFailed: 0,
    });
    expect(await pendingSchedules(tracking)).toEqual({ [A]: 1 });
  });
});
