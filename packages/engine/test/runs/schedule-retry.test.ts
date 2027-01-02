// WP-857: a schedule sync that failed or was cut short is finished by housekeeping.
import { createMemoryTrackingStore, MemoryScheduleStore } from '@spur/adapters-local';
import { SpurError } from '@spur/domain';
import type { CompiledChannel, CompiledConfig } from '@spur/ports';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSchedulesPending,
  markSchedulesPending,
  pendingSchedules,
  retryPendingSchedules,
  runHousekeeping,
  SCHEDULE_SYNC_MAX_MS,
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

const AT = new Date('2027-01-02T00:00:00.000Z');

describe('the pending schedule syncs', () => {
  const clock = { now: () => AT };

  it("REQ-CH-002 WP-857 AC1 a sync that is done leaves the notes of the tenant's other syncs", async () => {
    const tracking = createMemoryTrackingStore({ clock });
    const older = await markSchedulesPending(tracking, A, AT);
    const newer = await markSchedulesPending(tracking, A, AT);
    await clearSchedulesPending(tracking, A, [newer]);
    expect(await pendingSchedules(tracking)).toEqual({ [A]: { [older]: AT.toISOString() } });
    await clearSchedulesPending(tracking, A, [older]);
    expect(await pendingSchedules(tracking)).toEqual({});
  });

  it('REQ-CH-002 WP-857 AC1 parallel publishes of several tenants are all kept', async () => {
    const tracking = createMemoryTrackingStore({ clock });
    const tenants = [1, 2, 3, 4, 5].map((n) => `01900000-0000-7000-8000-00000000010${n}`);
    await Promise.all(tenants.map((t) => markSchedulesPending(tracking, t, AT)));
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
  const mark = (tenantId: string) =>
    markSchedulesPending(world.adapters.tracking, tenantId, world.adapters.clock.now());
  const syncsEnd = () => world.adapters.clock.advanceSeconds(SCHEDULE_SYNC_MAX_MS / 1000);
  const tenants = async () => Object.keys(await pendingSchedules(world.adapters.tracking));
  const run = () => runHousekeeping(housekeepingDeps(world, [], { scheduleRetry }), 'every15m');

  it('REQ-CH-002 WP-857 AC2 the current version of a pending tenant is applied and cleared', async () => {
    const { tracking } = world.adapters;
    await mark(A);
    current.set(A, config(A, 2, '*/5 * * * *'));
    syncsEnd();
    expect(await run()).toMatchObject({ schedulesSynced: 1, schedulesFailed: 0 });
    expect(schedules.list()).toMatchObject([{ id: scheduleIdOf(A, CHANNEL), cron: '*/5 * * * *' }]);
    expect(await pendingSchedules(tracking)).toEqual({});
    expect(await run()).toMatchObject({ schedulesSynced: 0, schedulesFailed: 0 });
  });

  it('REQ-CH-002 WP-857 AC2 a removal that failed is finished too', async () => {
    const { tracking } = world.adapters;
    const deps = { schedules, tracking, log: world.deps.log };
    await syncSchedules(deps, A, config(A, 1, '*/5 * * * *'));
    await mark(A);
    current.set(A, config(A, 2));
    await run();
    expect(schedules.list()).toEqual([]);
  });

  it('REQ-CH-002 WP-857 AC3 one failing tenant stays pending, the others sync and the pass fails', async () => {
    const { tracking } = world.adapters;
    await mark(A);
    await mark(B);
    current.set(B, config(B, 1, '0 * * * *'));
    syncsEnd();
    await expect(run()).rejects.toThrow('snapshot down');
    expect(schedules.list()).toMatchObject([{ id: scheduleIdOf(B, CHANNEL) }]);
    expect(await tenants()).toEqual([A]);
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

  it('REQ-CH-002 WP-857 AC1 a sync that may still be running is repaired now and stays noted', async () => {
    await mark(A);
    current.set(A, config(A, 1, '*/5 * * * *'));
    expect(await run()).toMatchObject({ schedulesSynced: 1 });
    expect(schedules.list()).toHaveLength(1);
    expect(await tenants()).toEqual([A]);
    syncsEnd();
    await run();
    expect(await tenants()).toEqual([]);
  });

  it('REQ-CH-002 WP-857 AC3 a snapshot older than the applied version changes nothing and stays noted', async () => {
    const { tracking } = world.adapters;
    await syncSchedules({ schedules, tracking, log: world.deps.log }, A, config(A, 3, '1 * * * *'));
    await mark(A);
    current.set(A, config(A, 2, '0 * * * *'));
    syncsEnd();
    expect(await run()).toMatchObject({ schedulesSynced: 0, schedulesFailed: 0 });
    expect(schedules.list()).toMatchObject([{ cron: '1 * * * *' }]);
    expect(await tenants()).toEqual([A]);
  });

  it('REQ-CH-002 WP-857 AC3 a tenant that keeps failing gathers no notes', async () => {
    await mark(A);
    for (let pass = 0; pass < 4; pass++) {
      syncsEnd();
      await expect(run()).rejects.toThrow('snapshot down');
    }
    const notes = (await pendingSchedules(world.adapters.tracking))[A] ?? {};
    expect(Object.keys(notes)).toHaveLength(1);
  });

  it('REQ-CH-002 WP-857 AC2 a schedule that was never recorded goes when its cron is cleared', async () => {
    const { tracking } = world.adapters;
    const deps = { schedules, tracking, log: world.deps.log };
    await mark(A);
    const putState = vi.spyOn(tracking, 'putState').mockRejectedValueOnce(new Error('table down'));
    await expect(syncSchedules(deps, A, config(A, 1, '*/5 * * * *'))).rejects.toThrow();
    putState.mockRestore();
    expect(schedules.list()).toHaveLength(1);

    current.set(A, config(A, 2));
    const newer = await mark(A);
    await syncSchedules(deps, A, config(A, 2));
    await clearSchedulesPending(tracking, A, [newer]);
    syncsEnd();
    await run();
    expect(schedules.list()).toEqual([]);
    expect(await tenants()).toEqual([]);
  });

  it('REQ-CH-002 WP-857 AC1 a sync that re-applies a newer version keeps what that one is unsure of', async () => {
    const { tracking } = world.adapters;
    const deps = { schedules, tracking, log: world.deps.log };
    const [x, y] = ['01900000-0000-7000-8000-0000000000e1', '01900000-0000-7000-8000-0000000000e2'];
    const two = (version: number, cron: string): CompiledConfig => {
      const base = config(A, version, cron);
      return {
        ...base,
        channels: [x, y].flatMap((id) => base.channels.map((c) => ({ ...c, id }))),
      };
    };
    const upsert = schedules.upsert.bind(schedules);
    const spy = vi.spyOn(schedules, 'upsert').mockImplementationOnce(async (...args) => {
      await upsert(...args);
      // Version 5 finishes now: it could not tell whether its change of `x` took effect.
      await tracking.putState(
        A,
        {
          namespace: 'sys.schedules',
          key: 'channels',
          value: {
            version: 5,
            channels: {
              [x]: { cron: '', timezone: '' },
              [y]: { cron: '5 * * * *', timezone: 'UTC' },
            },
          },
        },
        null,
      );
      await upsert(scheduleIdOf(A, x), '5 * * * *', 'UTC', args[3]);
    });
    spy.mockImplementation(async (id, cron, ...rest) => {
      if (cron === '5 * * * *') throw new Error('scheduler down');
      return upsert(id, cron, ...rest);
    });
    await expect(syncSchedules(deps, A, two(4, '4 * * * *'))).rejects.toThrow();
    await syncSchedules(deps, A, two(6, '4 * * * *'));
    expect(schedules.list().map((e) => e.cron)).toEqual(['4 * * * *', '4 * * * *']);
  });

  it('REQ-CH-002 WP-859 AC1 a channel on record that left the configuration loses its schedule', async () => {
    const { tracking } = world.adapters;
    await syncSchedules(
      { schedules, tracking, log: world.deps.log },
      A,
      config(A, 1, '*/5 * * * *'),
    );
    await mark(A);
    current.set(A, { ...config(A, 2), channels: [] });
    await run();
    expect(schedules.list()).toEqual([]);
  });

  it('REQ-CH-002 WP-859 AC1 a snapshot that cannot be read is a failure, not a missing one', async () => {
    await mark(A);
    syncsEnd();
    vi.spyOn(scheduleRetry.configSnapshots, 'current').mockRejectedValue(
      new SpurError('INTERNAL', 'Config snapshot failed verification'),
    );
    await expect(run()).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(await tenants()).toEqual([A]);
  });

  it('REQ-CH-002 WP-859 AC2 the failure line names the channels, at most ten', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `01900000-0000-7000-8000-0000000001${10 + i}`);
    await mark(A);
    const base = config(A, 1, '*/5 * * * *');
    current.set(A, {
      ...base,
      channels: ids.flatMap((id) => base.channels.map((c) => ({ ...c, id }))),
    });
    vi.spyOn(schedules, 'upsert').mockRejectedValue(new Error('scheduler down'));
    await expect(run()).rejects.toThrow();
    // The whole line, so that a cron or a setting in it fails the test.
    expect(world.lines.filter((l) => l.message === 'housekeeping.schedules_failed')).toEqual([
      {
        level: 'error',
        message: 'housekeeping.schedules_failed',
        tenantId: A,
        failedChannels: 12,
        channelIds: ids.slice(0, 10),
        errorName: 'SpurError',
        code: 'INTERNAL',
      },
    ]);
  });

  it('REQ-CH-002 WP-857 AC3 a tenant without a snapshot has nothing to sync', async () => {
    await mark(A);
    syncsEnd();
    vi.spyOn(scheduleRetry.configSnapshots, 'current').mockRejectedValue(
      new SpurError('NOT_FOUND', 'No config snapshot published for tenant'),
    );
    expect(await run()).toMatchObject({ schedulesSynced: 0, schedulesFailed: 0 });
    expect(await tenants()).toEqual([]);
  });

  it.each(['publish', 'housekeeping'] as const)(
    'REQ-CH-002 WP-857 AC1 an older sync of a %s that overwrites a newer one and fails is repaired',
    async (older) => {
      const { tracking } = world.adapters;
      const deps = { schedules, tracking, log: world.deps.log };
      const upsert = schedules.upsert.bind(schedules);
      current.set(A, config(A, 1, '1 * * * *'));
      const note = await mark(A);
      // The older sync stops at its first call until the newer one is done, then writes its cron
      // over the newer one, and every later call fails.
      const spy = vi.spyOn(schedules, 'upsert').mockImplementationOnce(async (...args) => {
        spy.mockImplementation(upsert);
        const newer = await mark(A);
        current.set(A, config(A, 2, '2 * * * *'));
        await syncSchedules(deps, A, config(A, 2, '2 * * * *'));
        await clearSchedulesPending(
          tracking,
          A,
          older === 'housekeeping' ? [newer, note] : [newer],
        );
        await upsert(...args);
        spy.mockRejectedValue(new Error('scheduler down'));
      });
      if (older === 'housekeeping') await expect(run()).rejects.toThrow();
      else {
        await expect(syncSchedules(deps, A, config(A, 1, '1 * * * *'))).rejects.toThrow();
      }
      expect(schedules.list()).toMatchObject([{ cron: '1 * * * *' }]);
      expect(await tenants()).toEqual([A]);

      spy.mockImplementation(upsert);
      syncsEnd();
      await run();
      expect(schedules.list()).toMatchObject([{ cron: '2 * * * *' }]);
      expect(await tenants()).toEqual([]);
    },
  );

  it('REQ-ARC-002 WP-857 AC4 without a shared scheduler the pass leaves pending syncs alone', async () => {
    const { tracking } = world.adapters;
    await mark(A);
    expect(await runHousekeeping(housekeepingDeps(world), 'every15m')).toMatchObject({
      schedulesSynced: 0,
      schedulesFailed: 0,
    });
    expect(await tenants()).toEqual([A]);
  });
});

describe('any overlap of syncs, failures and stops ends with the current schedules', () => {
  const log = { info() {}, warn() {}, error() {} };
  const CHANNELS = [1, 2, 3].map((n) => `01900000-0000-7000-8000-0000000000d${n}`);

  /** A small seeded generator (mulberry32), so a failing history can be run again. */
  function random(seed: number) {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
  }

  /**
   * One history: publishes and housekeeping passes of one tenant that overlap, with schedule calls
   * and tracking calls that fail before or after they take effect, and processes that stop for good. Then the faults
   * end, every sync's time passes, and housekeeping runs.
   */
  async function history(seed: number, stops: boolean) {
    const next = random(seed);
    const pick = (n: number) => Math.floor(next() * n);
    let now = AT.getTime();
    const tracking = createMemoryTrackingStore({ clock: { now: () => new Date(now) } });
    const store = new Map<string, string>();
    let faults = true;
    let latest = config(A, 1);
    const pause = async () => {
      for (let i = pick(6); i > 0; i--) await new Promise((resolve) => setImmediate(resolve));
    };

    /** The ports as one process sees them; after it stops, its calls never answer. */
    function processOf() {
      let calls = stops && faults && next() < 0.3 ? 1 + pick(8) : Number.POSITIVE_INFINITY;
      let stop = () => {};
      const stopped = new Promise<void>((resolve) => {
        stop = resolve;
      });
      const call = async <T>(effect: () => T | Promise<T>, fallible: boolean): Promise<T> => {
        if (faults) await pause();
        calls -= 1;
        if (calls < 0) {
          stop();
          return new Promise<T>(() => {});
        }
        const fails = fallible && faults && next() < 0.3;
        if (fails && next() < 0.5) throw new Error('refused');
        const answer = await effect();
        if (fails) throw new Error('no answer');
        return answer;
      };
      const ports = {
        schedules: {
          upsert: (id: string, cron: string) => call(() => void store.set(id, cron), true),
          remove: (id: string) => call(() => void store.delete(id), true),
        },
        tracking: {
          getState: (...args: Parameters<typeof tracking.getState>) =>
            call(() => tracking.getState(...args), true),
          putState: (...args: Parameters<typeof tracking.putState>) =>
            call(() => tracking.putState(...args), true),
        },
      };
      // A sync that could not be noted and then fails too is out of scope.
      const noting = {
        getState: (...args: Parameters<typeof tracking.getState>) =>
          call(() => tracking.getState(...args), false),
        putState: (...args: Parameters<typeof tracking.putState>) =>
          call(() => tracking.putState(...args), false),
      };
      return {
        noting,
        ports,
        run: (work: Promise<unknown>) => Promise.race([stopped, work.catch(() => {})]),
      };
    }

    const publish = () => {
      const { noting, ports, run } = processOf();
      const work = async () => {
        const note = await markSchedulesPending(noting, A, new Date(now));
        const base = config(A, latest.version + 1, '0 0 * * *');
        latest = {
          ...base,
          channels: CHANNELS.map((id) => {
            const { scheduleCron: _, ...channel } = base.channels[0] as CompiledChannel;
            return next() < 0.7
              ? { ...channel, id, scheduleCron: `${pick(3)} * * * *` }
              : { ...channel, id };
          }),
        };
        await syncSchedules({ ...ports, log }, A, latest);
        await clearSchedulesPending(ports.tracking, A, [note]);
      };
      return run(work());
    };
    const housekeeping = () => {
      const { ports, run } = processOf();
      const configSnapshots = { current: async () => latest };
      return run(retryPendingSchedules({ ...ports, configSnapshots }, new Date(now), log));
    };

    const running: Promise<unknown>[] = [];
    for (let i = 2 + pick(4); i > 0; i--) {
      running.push(next() < 0.7 ? publish() : housekeeping());
      await pause();
    }
    await Promise.all(running);
    faults = false;
    now += SCHEDULE_SYNC_MAX_MS;
    await housekeeping();
    const wanted = Object.fromEntries(
      latest.channels.flatMap((c) =>
        c.scheduleCron === undefined ? [] : [[scheduleIdOf(A, c.id), c.scheduleCron]],
      ),
    );
    return { held: Object.fromEntries(store), wanted, pending: await pendingSchedules(tracking) };
  }

  it('REQ-CH-002 WP-857 AC1 when calls fail', async () => {
    for (let seed = 1; seed <= 400; seed++) {
      const { held, wanted, pending } = await history(seed, false);
      expect({ seed, held, pending }).toEqual({ seed, held: wanted, pending: {} });
    }
  });

  it('REQ-CH-002 WP-857 AC1 when processes stop too', async () => {
    for (let seed = 1; seed <= 400; seed++) {
      const { held, wanted, pending } = await history(seed, true);
      expect({ seed, held, pending }).toEqual({ seed, held: wanted, pending: {} });
    }
  });
});
