// Scheduled runs (WP-309b): schedules per channel, one run per tick, the poller lease, the post-action
// and channel health.
import { readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { MemoryScheduleStore } from '@spur/adapters-local';
import {
  CHANNEL_POLL_FAILURES_METRIC,
  createChannelRegistry,
  createChannelStateStore,
  registerLocaldirChannel,
} from '@spur/channels';
import { createChannelSettingsRegistry, isSpurError, SpurError } from '@spur/domain';
import { describe, expect, it, vi } from 'vitest';
import {
  ScheduleSyncError,
  scheduleIdOf,
  scheduleTarget,
  syncSchedules,
  tickRunId,
} from '../../src/index.ts';
import { TENANT } from '../framework/support.ts';
import { artifact, CHANNEL, interchange, ordersMessage, ROUTE } from '../parse/support.ts';
import { SMALL } from '../receive/support.ts';
import {
  filesIn,
  POLL_SETTINGS,
  runIdsOf,
  runOf,
  type ScheduledWorld,
  scheduledWorld,
  tick,
  work,
  workerHandlers,
} from './support.ts';

const NOTHING = { applied: false, upserted: [], removed: [] };

/** The file artifacts of a run, by file name. */
async function filesOfRun(world: ScheduledWorld, runId: string): Promise<Record<string, string>> {
  const ids = world.jobs
    .filter(({ queue, job }) => queue === 'process' && job.runId === runId)
    .map(({ job }) => job.artifactId);
  const files = await Promise.all([...new Set(ids)].map((id) => artifact(world, id)));
  return Object.fromEntries(files.map((f) => [f.filename ?? '', f.status]));
}

describe('WP-309b schedules', () => {
  it('section 8 AC1 a channel with */5 * * * * gets one schedule and loses it when deactivated', async () => {
    const world = await scheduledWorld();
    expect(world.schedules.list()).toEqual([
      {
        id: scheduleIdOf(TENANT, CHANNEL),
        cron: '*/5 * * * *',
        timezone: 'UTC',
        target: scheduleTarget(TENANT, CHANNEL),
      },
    ]);
    expect(scheduleIdOf(TENANT, CHANNEL).length).toBeLessThanOrEqual(64);
    expect(scheduleTarget(TENANT, CHANNEL)).toMatchObject({
      tenantId: TENANT,
      artifactId: CHANNEL,
      stage: 'received',
    });

    await world.setChannel({ scheduleCron: '0 * * * *', timezone: 'Europe/Berlin' });
    expect(world.schedules.list()).toMatchObject([
      { cron: '0 * * * *', timezone: 'Europe/Berlin' },
    ]);

    await world.setChannel(null);
    expect(world.schedules.list()).toEqual([]);
  });

  it('section 8 AC1 a channel without a cron, or outbound, gets no schedule', async () => {
    const world = await scheduledWorld();
    const before = await world.adapters.configSnapshots.current(TENANT);
    const { scheduleCron: _, ...withoutCron } = world.channel;
    await world.adapters.configSnapshots.publish(TENANT, {
      ...before,
      version: before.version + 1,
      channels: before.channels.map((c) =>
        c.id === CHANNEL ? withoutCron : { ...c, scheduleCron: '*/5 * * * *' },
      ),
    });
    const deps = {
      schedules: world.schedules,
      tracking: world.adapters.tracking,
      log: world.deps.log,
    };
    const after = await world.adapters.configSnapshots.current(TENANT);
    expect(await syncSchedules(deps, TENANT, after)).toEqual({
      applied: true,
      upserted: [],
      removed: [CHANNEL],
    });
    expect(world.schedules.list()).toEqual([]);
    // An older snapshot seen late changes nothing, and so does the same one again.
    expect(await syncSchedules(deps, TENANT, before)).toEqual(NOTHING);
    expect(await syncSchedules(deps, TENANT, after)).toEqual(NOTHING);
    expect(world.schedules.list()).toEqual([]);
  });
  it('section 8 AC1 syncs of two snapshot versions at the same time leave the newer schedules', async () => {
    const world = await scheduledWorld();
    const base = await world.adapters.configSnapshots.current(TENANT);
    const deps = {
      schedules: world.schedules,
      tracking: world.adapters.tracking,
      log: world.deps.log,
    };
    const older = {
      ...base,
      version: base.version + 1,
      channels: base.channels.map((c) =>
        c.id === CHANNEL ? { ...c, scheduleCron: '1 * * * *' } : c,
      ),
    };
    const newer = {
      ...base,
      version: base.version + 2,
      channels: base.channels.map((c) =>
        c.id === CHANNEL ? { ...c, scheduleCron: '2 * * * *' } : c,
      ),
    };
    await Promise.all([syncSchedules(deps, TENANT, newer), syncSchedules(deps, TENANT, older)]);
    expect(world.schedules.list()).toMatchObject([{ cron: '2 * * * *' }]);
  });
});

describe('WP-718 partial schedule sync', () => {
  /** The world's snapshot with two more polled inbound channels, as a newer version. */
  async function threeChannels(world: ScheduledWorld) {
    const base = await world.adapters.configSnapshots.current(TENANT);
    const extra = ['01940000-0000-7000-8000-0000000000b1', '01940000-0000-7000-8000-0000000000b2'];
    const channels = [
      world.channel,
      ...extra.map((id, i) => ({ ...world.channel, id, code: `in-x${i}`, name: id })),
    ];
    // A new cron for the first channel, so all three are upserted.
    const config = {
      ...base,
      version: base.version + 1,
      channels: [
        ...channels.map((c) => ({ ...c, scheduleCron: '1 * * * *' })),
        ...base.channels.filter((c) => c.id !== CHANNEL),
      ],
    };
    return { config, ids: channels.map((c) => c.id) };
  }

  it('WP-718 AC1 a sync that fails after two upserts reports both in the error', async () => {
    const world = await scheduledWorld();
    const { config, ids } = await threeChannels(world);
    const schedules = new MemoryScheduleStore();
    const upsert = schedules.upsert.bind(schedules);
    vi.spyOn(schedules, 'upsert').mockImplementation(async (id, ...rest) => {
      if (id === scheduleIdOf(TENANT, ids[2] ?? '')) {
        throw new SpurError('CHANNEL_UNREACHABLE', 'scheduler down');
      }
      return upsert(id, ...rest);
    });
    const deps = { schedules, tracking: world.adapters.tracking, log: world.deps.log };
    const error = await syncSchedules(deps, TENANT, config).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScheduleSyncError);
    if (!(error instanceof ScheduleSyncError)) return;
    expect(error.partial).toEqual({ applied: false, upserted: ids.slice(0, 2), removed: [] });
    // The cause's code is kept, so a caller that logs the code sees the same one as before.
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    expect(isSpurError(error.cause) && error.cause.message).toBe('scheduler down');
    expect(schedules.list().map((e) => e.id)).toEqual(
      ids.slice(0, 2).map((id) => scheduleIdOf(TENANT, id)),
    );
  });

  it('WP-718 AC1 an error that is not a SpurError is reported as INTERNAL with the partial result', async () => {
    const world = await scheduledWorld();
    const { config, ids } = await threeChannels(world);
    const deps = {
      schedules: world.schedules,
      tracking: {
        getState: world.adapters.tracking.getState.bind(world.adapters.tracking),
        putState: async () => {
          throw new Error('database down');
        },
      },
      log: world.deps.log,
    };
    const error = await syncSchedules(deps, TENANT, config).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScheduleSyncError);
    if (!(error instanceof ScheduleSyncError)) return;
    expect(error.code).toBe('INTERNAL');
    expect(error.partial.upserted).toEqual(ids);
  });

  /** A store that refuses the schedules of `down`, and counts its calls. */
  function flakyStore(down: Set<string>) {
    const schedules = new MemoryScheduleStore();
    const upsert = schedules.upsert.bind(schedules);
    const spy = vi.spyOn(schedules, 'upsert').mockImplementation(async (id, ...rest) => {
      if (down.has(id)) throw new Error('scheduler down');
      return upsert(id, ...rest);
    });
    return { schedules, upserts: () => spy.mock.calls.map(([id]) => id) };
  }

  it('REQ-CH-002 WP-858 AC2 one failing schedule does not stop the others, and a retry sends only it', async () => {
    const world = await scheduledWorld();
    const { config, ids } = await threeChannels(world);
    const names = ids.map((id) => scheduleIdOf(TENANT, id));
    const down = new Set([names[0] ?? '']);
    const { schedules, upserts } = flakyStore(down);
    const deps = { schedules, tracking: world.adapters.tracking, log: world.deps.log };
    await expect(syncSchedules(deps, TENANT, config)).rejects.toBeInstanceOf(ScheduleSyncError);
    expect(schedules.list().map((e) => e.id)).toEqual(names.slice(1));

    down.clear();
    const sent = upserts().length;
    expect(await syncSchedules(deps, TENANT, config)).toEqual({
      applied: true,
      upserted: ids.slice(0, 1),
      removed: [],
    });
    expect(upserts().slice(sent)).toEqual(names.slice(0, 1));
    expect(schedules.list()).toHaveLength(3);
    expect(await syncSchedules(deps, TENANT, config)).toEqual(NOTHING);
  });

  it('REQ-CH-002 WP-859 AC2 the error names the channels that failed in the last attempt only', async () => {
    const world = await scheduledWorld();
    const { config, ids } = await threeChannels(world);
    const { tracking } = world.adapters;
    const down = new Set([scheduleIdOf(TENANT, ids[0] ?? '')]);
    const { schedules } = flakyStore(down);
    vi.spyOn(tracking, 'putState').mockImplementationOnce(async () => {
      down.clear();
      down.add(scheduleIdOf(TENANT, ids[1] ?? ''));
      throw new SpurError('CONFLICT', 'State entry version changed');
    });
    await expect(
      syncSchedules({ schedules, tracking, log: world.deps.log }, TENANT, config),
    ).rejects.toMatchObject({ failedChannels: [ids[1]] });
  });

  it('REQ-CH-002 WP-859 AC2 the error names a channel whose schedule could not be removed', async () => {
    const world = await scheduledWorld();
    const config = await world.adapters.configSnapshots.current(TENANT);
    const { schedules } = world;
    vi.spyOn(schedules, 'remove').mockRejectedValueOnce(new Error('scheduler down'));
    await expect(
      syncSchedules({ schedules, tracking: world.adapters.tracking, log: world.deps.log }, TENANT, {
        ...config,
        version: config.version + 1,
        channels: config.channels.filter((c) => c.id !== CHANNEL),
      }),
    ).rejects.toMatchObject({ failedChannels: [CHANNEL] });
  });

  it('REQ-CH-002 WP-858 AC3 schedules of a partly applied version are removed by the next version', async () => {
    const world = await scheduledWorld();
    const { config, ids } = await threeChannels(world);
    const { schedules } = flakyStore(new Set([scheduleIdOf(TENANT, ids[0] ?? '')]));
    const remove = vi.spyOn(schedules, 'remove');
    const deps = { schedules, tracking: world.adapters.tracking, log: world.deps.log };
    await expect(syncSchedules(deps, TENANT, config)).rejects.toBeInstanceOf(ScheduleSyncError);
    await syncSchedules(deps, TENANT, {
      ...config,
      version: config.version + 1,
      channels: config.channels.filter((c) => !ids.includes(c.id)),
    });
    expect(schedules.list()).toEqual([]);
    expect(remove.mock.calls.map(([id]) => id).sort()).toEqual(
      ids.map((id) => scheduleIdOf(TENANT, id)).sort(),
    );
  });

  it('REQ-CH-002 WP-858 AC3 a schedule whose removal failed is set again when it is wanted again', async () => {
    const world = await scheduledWorld();
    const config = await world.adapters.configSnapshots.current(TENANT);
    const { schedules } = world;
    const deps = { schedules, tracking: world.adapters.tracking, log: world.deps.log };
    const remove = schedules.remove.bind(schedules);
    // The schedule is gone, but the answer is lost.
    vi.spyOn(schedules, 'remove').mockImplementationOnce(async (id) => {
      await remove(id);
      throw new Error('no answer');
    });
    await expect(
      syncSchedules(deps, TENANT, {
        ...config,
        version: config.version + 1,
        channels: config.channels.filter((c) => c.id !== CHANNEL),
      }),
    ).rejects.toBeInstanceOf(ScheduleSyncError);
    await syncSchedules(deps, TENANT, { ...config, version: config.version + 2 });
    expect(schedules.list()).toMatchObject([
      { id: scheduleIdOf(TENANT, CHANNEL), cron: '*/5 * * * *' },
    ]);
  });

  it('REQ-CH-002 WP-858 AC3 a schedule whose change failed is set again when the change is undone', async () => {
    const world = await scheduledWorld();
    const before = await world.adapters.configSnapshots.current(TENANT);
    const { config, ids } = await threeChannels(world);
    const name = scheduleIdOf(TENANT, ids[0] ?? '');
    const down = new Set([name]);
    const { schedules, upserts } = flakyStore(down);
    const deps = { schedules, tracking: world.adapters.tracking, log: world.deps.log };
    await expect(syncSchedules(deps, TENANT, config)).rejects.toBeInstanceOf(ScheduleSyncError);
    down.clear();
    await syncSchedules(deps, TENANT, { ...before, version: config.version + 1 });
    expect(upserts().at(-1)).toBe(name);
    expect(schedules.list()).toMatchObject([{ id: name, cron: '*/5 * * * *' }]);
  });
});

describe('WP-309b scheduled runs', () => {
  it('section 8 REQ-ENG-001 AC2 a tick polls the channel and processes its files under one run', async () => {
    const world = await scheduledWorld();
    await world.drop('a.edi', interchange([ordersMessage('A')]));
    await world.drop('b.edi', interchange([ordersMessage('B')]));
    await tick(world);
    await work(world);

    const [runId, ...others] = runIdsOf(world);
    expect(others).toEqual([]);
    expect(await runOf(world, runId ?? '')).toMatchObject({
      trigger: 'schedule',
      routeId: ROUTE,
      status: 'ok',
      counts: { pending: 0, error: 0 },
    });
    expect(await filesOfRun(world, runId ?? '')).toEqual({ 'a.edi': 'ok', 'b.edi': 'ok' });
    expect(await readdir(world.folders.in)).toEqual([]);
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(2);
  });

  it('section 8 SPEC-Q-283 AC2 every tick with files is a run of its own; an empty tick writes no run', async () => {
    const world = await scheduledWorld();
    await tick(world);
    await work(world);
    await world.drop('a.edi', SMALL);
    await tick(world);
    await work(world);
    const ingest = world.jobs.filter(({ queue }) => queue === 'ingest');
    expect(ingest).toHaveLength(2);
    // Both ticks send the same job; the message names the run.
    expect(ingest[0]?.job).toEqual(ingest[1]?.job);
    const runs = world.lines.filter((l) => l.message === 'ingest.tick_done');
    expect(runs.map((l) => [l.received, l.run])).toEqual([
      [0, false],
      [1, true],
    ]);
    const [first, second] = runs.map((l) => l.runId as string);
    expect(first).not.toBe(second);
    expect(await world.adapters.tracking.getRun(TENANT, first ?? '')).toBeNull();
    expect(await runOf(world, second ?? '')).toMatchObject({ status: 'ok', counts: { ok: 4 } });
    expect(runIdsOf(world)).toEqual([second]);
  });

  it('section 8 REQ-CH-007 AC2 a tick while another poll holds the channel lease is skipped', async () => {
    const world = await scheduledWorld();
    await world.drop('a.edi', SMALL);
    const state = createChannelStateStore(world.adapters.tracking, world.adapters.clock, TENANT);
    expect(await state.takeLease(CHANNEL, 'previous-run', 300)).toBe(true);
    await tick(world);
    await work(world);

    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'ingest.tick_skipped', reason: 'lease-held' }),
    );
    expect(world.jobs.filter(({ queue }) => queue !== 'ingest')).toEqual([]);
    expect(await readdir(world.folders.in)).toEqual(['a.edi']);
    expect(world.adapters.queue.deadLetters('ingest')).toEqual([]);

    // Once the lease is released the next tick takes the file.
    await state.releaseLease(CHANNEL, 'previous-run');
    await tick(world);
    await work(world);
    expect(await readdir(world.folders.in)).toEqual([]);
  });

  it('REQ-CH-007 AC2 a redelivered tick whose poll is still running comes back later', async () => {
    const world = await scheduledWorld();
    await world.drop('a.edi', SMALL);
    const job = scheduleTarget(TENANT, CHANNEL);
    const runId = tickRunId(CHANNEL, 'm-1');
    await world.adapters.tracking.createRun(TENANT, {
      id: runId,
      trigger: 'schedule',
      startedAt: world.adapters.clock.now().toISOString(),
      open: true,
    });
    const state = createChannelStateStore(world.adapters.tracking, world.adapters.clock, TENANT);
    await state.takeLease(CHANNEL, `${runId}.first`, 300);
    const { ingest } = workerHandlers(world.deps);
    expect(await ingest([{ messageId: 'm-1', receiveCount: 2, job }])).toEqual(['m-1']);

    // The first attempt died; its lease ends and the redelivery finishes the tick in the same run.
    world.adapters.clock.advanceSeconds(301);
    expect(await ingest([{ messageId: 'm-1', receiveCount: 3, job }])).toEqual([]);
    await work(world);
    expect(await runOf(world, runId)).toMatchObject({
      trigger: 'schedule',
      status: 'ok',
      counts: { ok: 4, pending: 0, error: 0 },
    });
  });

  it('section 8 a tick for a channel that is no longer active is dropped', async () => {
    const world = await scheduledWorld();
    const job = scheduleTarget(TENANT, CHANNEL);
    await world.setChannel(null);
    await world.adapters.queue.send('ingest', [job]);
    await work(world);
    expect(world.lines).toContainEqual(expect.objectContaining({ message: 'ingest.no_channel' }));
    expect(world.adapters.queue.deadLetters('ingest')).toEqual([]);
  });
});

describe('WP-309b ingest messages', () => {
  it('REQ-ENG-002 an invalid ingest message is dropped and one of another stage fails', async () => {
    const world = await scheduledWorld();
    const { ingest } = workerHandlers(world.deps);
    const job = scheduleTarget(TENANT, CHANNEL);
    const bad = { ...job, extra: 1 } as unknown as typeof job;
    expect(await ingest([{ messageId: 'm-1', receiveCount: 1, job: bad }])).toEqual([]);
    expect(world.lines.at(-1)).toMatchObject({ message: 'job.invalid', queue: 'ingest' });
    const parsed = { ...job, stage: 'parsed' as const };
    expect(await ingest([{ messageId: 'm-2', receiveCount: 1, job: parsed }])).toEqual(['m-2']);
    expect(world.lines.at(-1)).toMatchObject({ message: 'job.no_handler', code: 'INTERNAL' });
  });

  it('section 8 a tick whose config cannot be loaded comes back', async () => {
    const world = await scheduledWorld();
    const { ingest } = workerHandlers(world.deps);
    const job = {
      ...scheduleTarget(TENANT, CHANNEL),
      tenantId: '01900000-0000-7000-8000-0000000000ff',
    };
    expect(await ingest([{ messageId: 'm-1', receiveCount: 1, job }])).toEqual(['m-1']);
    expect(world.lines.at(-1)).toMatchObject({ message: 'ingest.failed', code: 'NOT_FOUND' });
  });
});

describe('WP-309b post-action', () => {
  it('REQ-CH-002 NFR-08 AC3 a remote file is touched only after the sink commits', async () => {
    const world = await scheduledWorld();
    const seen: { artifact: boolean; blob: boolean }[] = [];
    const exists = async (key: string | undefined): Promise<boolean> => {
      if (key === undefined) return false;
      try {
        await world.adapters.blobs.get(key);
        return true;
      } catch {
        return false;
      }
    };
    world.deps.channels = createChannelRegistry(createChannelSettingsRegistry());
    registerLocaldirChannel(world.deps.channels, {
      fs: {
        async rename(from, to) {
          // The outbound side renames its temporary upload too.
          if (!from.startsWith(world.folders.in)) return rename(from, to);
          const [process] = world.jobs.filter(({ queue }) => queue === 'process');
          const id = process?.job.artifactId ?? '';
          const file = await world.adapters.tracking.getArtifact(TENANT, id);
          seen.push({ artifact: file !== null, blob: await exists(file?.blob?.key) });
          await rename(from, to);
        },
      },
    });
    await world.setChannel({
      settings: { folder: world.folders.in, minAgeSeconds: 0, postAction: 'move', moveTo: 'done' },
    });
    await world.drop('a.edi', SMALL);
    await tick(world);
    await work(world);
    expect(seen).toEqual([{ artifact: true, blob: true }]);
    expect(await readdir(join(world.folders.in, 'done'))).toEqual(['a.edi']);
  });

  it('REQ-CH-002 NFR-08 AC3 a receive that fails leaves the remote file for the next tick', async () => {
    const world = await scheduledWorld();
    await world.drop('a.edi', SMALL);
    const { blobs } = world.adapters;
    const put = blobs.put.bind(blobs);
    let failing = true;
    blobs.put = async (...args) => {
      if (failing) throw new Error('store down');
      return put(...args);
    };
    await tick(world);
    await work(world);
    expect(await readdir(world.folders.in)).toEqual(['a.edi']);
    const [failed] = world.lines
      .filter((l) => l.message === 'ingest.tick_done')
      .map((l) => l.runId);
    expect(await runOf(world, failed as string)).toMatchObject({ status: 'error' });

    failing = false;
    await tick(world);
    await work(world);
    expect(await readdir(world.folders.in)).toEqual([]);
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(1);
  });
});

describe('WP-309b channel health', () => {
  it('REQ-CH-011 AC4 three consecutive failed polls set the failure count and emit ChannelPollFailures', async () => {
    const world = await scheduledWorld();
    await rm(world.folders.in, { recursive: true });
    for (let i = 0; i < 3; i++) {
      await tick(world);
      await work(world);
    }
    const state = createChannelStateStore(world.adapters.tracking, world.adapters.clock, TENANT);
    expect(await state.getHealth(CHANNEL)).toMatchObject({
      consecutiveFailures: 3,
      lastErrorCode: 'CHANNEL_UNREACHABLE',
    });
    const emitted = world.metrics.filter((m) => CHANNEL_POLL_FAILURES_METRIC in m);
    expect(emitted).toHaveLength(3);
    expect(emitted[0]).toMatchObject({ ChannelPollFailures: 1, channelType: 'localdir' });
    const runs = world.lines.filter((l) => l.message === 'ingest.tick_done');
    expect(runs.map((l) => l.errorCode)).toEqual(Array(3).fill('CHANNEL_UNREACHABLE'));
    expect(world.adapters.queue.deadLetters('ingest')).toEqual([]);
  });

  it('REQ-CH-011 AC4 a successful poll resets the failure count', async () => {
    const world = await scheduledWorld();
    await world.setChannel({
      settings: { folder: `${world.folders.in}-missing`, ...POLL_SETTINGS },
    });
    await tick(world);
    await work(world);
    await world.setChannel({ settings: { folder: world.folders.in, ...POLL_SETTINGS } });
    await tick(world);
    await work(world);
    const state = createChannelStateStore(world.adapters.tracking, world.adapters.clock, TENANT);
    expect(await state.getHealth(CHANNEL)).toMatchObject({ consecutiveFailures: 0 });
  });
});

describe('WP-309b fast path', () => {
  it('REQ-ENG-015 AC7 a polled single-document file uses at most three queue messages', async () => {
    const world = await scheduledWorld();
    await world.drop('a.edi', SMALL);
    await tick(world);
    await work(world);
    expect(world.jobs.map(({ queue }) => queue)).toEqual(['ingest', 'process', 'deliver']);
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(1);
  });
});
