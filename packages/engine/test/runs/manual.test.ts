// Manual route runs (WP-309d): `runRoute` queues one ingest job for a `manual` run, and the ingest
// handler polls the route's inbound channels into it.
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createChannelStateStore, registerHttpChannels } from '@spur/channels';
import type { CompiledChannel, CompiledConfig, Job, ReceivedJob } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import { TENANT } from '../framework/support.ts';
import { CHANNEL, interchange, ordersMessage, ROUTE } from '../parse/support.ts';
import { SMALL } from '../receive/support.ts';
import {
  ACTOR,
  POLL_SETTINGS,
  runOf,
  type ScheduledWorld,
  scheduledWorld,
  work,
  workerHandlers,
} from './support.ts';

const SECOND = '01900000-0000-7000-8000-0000000000c4';
const PUSHED = '01900000-0000-7000-8000-0000000000c5';
const UNKNOWN_ROUTE = '01900000-0000-7000-8000-0000000000df';

/** Publishes the route with these inbound channels, in this order, beside the current ones. */
async function feedRoute(world: ScheduledWorld, channels: CompiledChannel[]): Promise<void> {
  const config = await world.adapters.configSnapshots.current(TENANT);
  const ids = new Set(channels.map((c) => c.id));
  const route = config.routes.find((r) => r.id === ROUTE);
  const [leg] = route?.inbound ?? [];
  if (leg === undefined) throw new Error('no inbound leg');
  const next: CompiledConfig = {
    ...config,
    version: config.version + 1,
    channels: [...config.channels.filter((c) => !ids.has(c.id)), ...channels],
    routes: config.routes.map((r) =>
      r.id === ROUTE
        ? {
            ...r,
            inbound: channels.map((c, i) => ({
              ...leg,
              id: `01900000-0000-7000-8000-0000000001${String(i).padStart(2, '0')}`,
              channelId: c.id,
              seq: i + 1,
            })),
          }
        : r,
    ),
  };
  await world.adapters.configSnapshots.publish(TENANT, next);
}

/** A second polled `localdir` channel on a folder of its own. */
async function secondChannel(world: ScheduledWorld): Promise<CompiledChannel & { folder: string }> {
  const folder = await mkdtemp(`${world.folders.in}-second-`);
  return {
    ...world.channel,
    id: SECOND,
    code: 'in-c4',
    name: SECOND,
    settings: { folder, ...POLL_SETTINGS },
    folder,
  };
}

async function dropIn(world: ScheduledWorld, folder: string, name: string, body: string) {
  const path = join(folder, name);
  await writeFile(path, body);
  const old = new Date(world.adapters.clock.now().getTime() - 3_600_000);
  await utimes(path, old, old);
}

const ingestJobs = (world: ScheduledWorld): Job[] =>
  world.jobs.filter(({ queue }) => queue === 'ingest').map(({ job }) => job);

/** How often the run was completed. */
function countCompletions(world: ScheduledWorld): (runId: string) => number {
  const { tracking } = world.adapters;
  const complete = vi.spyOn(tracking, 'completeRun');
  return (runId) => complete.mock.calls.filter(([, id]) => id === runId).length;
}

describe('WP-309d runRoute', () => {
  it('REQ-API-009 WP-309d AC1 runRoute returns a manual run and sends one ingest job', async () => {
    const world = await scheduledWorld();
    await world.drop('a.edi', interchange([ordersMessage('A')]));
    await world.drop('b.edi', interchange([ordersMessage('B')]));

    const run = await world.runs.runRoute(TENANT, ROUTE, ACTOR);

    expect(run).toMatchObject({ trigger: 'manual', status: 'running', routeId: ROUTE, open: true });
    expect(await readdir(world.folders.in)).toEqual(['a.edi', 'b.edi']);
    expect(world.jobs).toEqual([
      {
        queue: 'ingest',
        job: {
          tenantId: TENANT,
          artifactId: CHANNEL,
          stage: 'received',
          attempt: 0,
          runId: run.id,
          traceparent: expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/),
        },
      },
    ]);
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'run.route_started', runId: run.id, actor: ACTOR }),
    );
  });

  it('section 8 CR-031 WP-309d AC2 the worker receives both files under the manual run, which ends ok', async () => {
    const world = await scheduledWorld();
    await world.drop('a.edi', interchange([ordersMessage('A')]));
    await world.drop('b.edi', interchange([ordersMessage('B')]));
    const completions = countCompletions(world);

    const run = await world.runs.runRoute(TENANT, ROUTE, ACTOR);
    await work(world);

    const done = await runOf(world, run.id);
    expect(done).toMatchObject({ trigger: 'manual', status: 'ok' });
    expect(done.counts).toMatchObject({ pending: 0, error: 0 });
    expect(done.counts.ok).toBeGreaterThan(0);
    const files = world.jobs.filter(({ queue }) => queue === 'process');
    expect(new Set(files.map(({ job }) => job.runId))).toEqual(new Set([run.id]));
    expect(await readdir(world.folders.in)).toEqual([]);
    expect(completions(run.id)).toBe(1);
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'ingest.manual_done', received: 2, failed: 0 }),
    );
  });

  it('CR-031 REQ-TRK-003 WP-309d AC3 two pollable channels fill one run, sealed after both polls', async () => {
    const world = await scheduledWorld();
    const second = await secondChannel(world);
    await feedRoute(world, [world.channel, second]);
    await world.drop('a.edi', interchange([ordersMessage('A')]));
    await dropIn(world, second.folder, 'b.edi', interchange([ordersMessage('B')]));
    const { tracking } = world.adapters;
    const completions = countCompletions(world);
    const polledBeforeSeal: string[][] = [];
    const realSeal = tracking.sealRun.bind(tracking);
    const sealSpy = vi.spyOn(tracking, 'sealRun');
    sealSpy.mockImplementation(async (tenantId, runId) => {
      polledBeforeSeal.push([
        ...(await readdir(world.folders.in)),
        ...(await readdir(second.folder)),
      ]);
      return realSeal(tenantId, runId);
    });

    const run = await world.runs.runRoute(TENANT, ROUTE, ACTOR);
    await work(world);

    // Both folders were emptied before the seal.
    expect(polledBeforeSeal).toEqual([[]]);
    const files = world.jobs.filter(({ queue }) => queue === 'process');
    expect(files).toHaveLength(2);
    expect(new Set(files.map(({ job }) => job.runId))).toEqual(new Set([run.id]));
    expect(await runOf(world, run.id)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, error: 0 },
    });
    expect(completions(run.id)).toBe(1);
  });

  it('SPEC-Q-300 WP-309d AC4 an unknown route is NOT_FOUND and writes no run', async () => {
    const world = await scheduledWorld();
    const createRun = vi.spyOn(world.adapters.tracking, 'createRun');
    await expect(world.runs.runRoute(TENANT, UNKNOWN_ROUTE, ACTOR)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(createRun).not.toHaveBeenCalled();
    expect(world.jobs).toEqual([]);
  });

  it('SPEC-Q-300 WP-309d AC4 a route fed only by push channels is CONFIG_INVALID and writes no run', async () => {
    const world = await scheduledWorld();
    registerHttpChannels(world.deps.channels, { clock: world.adapters.clock });
    await feedRoute(world, [
      { ...world.channel, id: PUSHED, code: 'in-c5', type: 'http-in', settings: {} },
    ]);
    const createRun = vi.spyOn(world.adapters.tracking, 'createRun');
    await expect(world.runs.runRoute(TENANT, ROUTE, ACTOR)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      details: { routeId: ROUTE, mode: 'poll' },
    });
    expect(createRun).not.toHaveBeenCalled();
    expect(world.jobs).toEqual([]);
  });

  it('SPEC-Q-302 WP-309d AC4 without a channel registry, a push-only route is refused too', async () => {
    const world = await scheduledWorld();
    await feedRoute(world, [
      { ...world.channel, id: PUSHED, code: 'in-c5', type: 'http-in', settings: {} },
    ]);
    const { createRunFunctions } = await import('../../src/index.ts');
    const { channels: _, ...withoutRegistry } = world.deps;
    const runs = createRunFunctions(withoutRegistry);
    await expect(runs.runRoute(TENANT, ROUTE, ACTOR)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      details: { mode: 'poll' },
    });
    // A polling type is accepted without a registry; the worker's registry decides the poll.
    await feedRoute(world, [world.channel]);
    expect(await runs.runRoute(TENANT, ROUTE, ACTOR)).toMatchObject({ trigger: 'manual' });
  });

  it('REQ-API-009 WP-309d AC4 invalid arguments are CONFIG_INVALID', async () => {
    const world = await scheduledWorld();
    await expect(world.runs.runRoute('t', ROUTE, ACTOR)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
    await expect(world.runs.runRoute(TENANT, 'r', ACTOR)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
    await expect(world.runs.runRoute(TENANT, ROUTE, '')).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  });

  it('WP-309d AC7 a send of the ingest job that throws ends the run sealed in error and rejects', async () => {
    const world = await scheduledWorld();
    const down = new Error('queue down');
    vi.mocked(world.adapters.queue.send).mockRejectedValueOnce(down);
    const createRun = vi.spyOn(world.adapters.tracking, 'createRun');

    await expect(world.runs.runRoute(TENANT, ROUTE, ACTOR)).rejects.toBe(down);

    const runId = (await createRun.mock.results[0]?.value)?.id as string;
    expect(await runOf(world, runId)).toMatchObject({
      trigger: 'manual',
      status: 'error',
      counts: { pending: 0, ok: 0, error: 0 },
    });
    expect((await world.adapters.tracking.getRun(TENANT, runId))?.open).not.toBe(true);
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'run.route_failed', runId }),
    );
  });
});

describe('WP-309d empty manual runs', () => {
  it('SPEC-Q-300 WP-309d AC5 a manual poll that finds no file ends ok with zero counts', async () => {
    const world = await scheduledWorld();
    const run = await world.runs.runRoute(TENANT, ROUTE, ACTOR);
    await work(world);
    expect(await runOf(world, run.id)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 0, error: 0 },
    });
  });

  it('SPEC-Q-300 WP-309d AC5 a manual poll whose only channel fails ends error with zero counts', async () => {
    const world = await scheduledWorld();
    await rm(world.folders.in, { recursive: true });
    const run = await world.runs.runRoute(TENANT, ROUTE, ACTOR);
    await work(world);
    expect(await runOf(world, run.id)).toMatchObject({
      status: 'error',
      counts: { pending: 0, ok: 0, error: 0 },
    });
    expect(world.adapters.queue.deadLetters('ingest')).toEqual([]);
  });

  it('SPEC-Q-300 REQ-CH-007 WP-309d AC5 a held lease skips the channel and ends the run error', async () => {
    const world = await scheduledWorld();
    await world.drop('a.edi', SMALL);
    const state = createChannelStateStore(world.adapters.tracking, world.adapters.clock, TENANT);
    expect(await state.takeLease(CHANNEL, 'scheduled-poll', 300)).toBe(true);

    const run = await world.runs.runRoute(TENANT, ROUTE, ACTOR);
    await work(world);

    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'ingest.manual_skipped', channelId: CHANNEL }),
    );
    expect(await readdir(world.folders.in)).toEqual(['a.edi']);
    expect(await runOf(world, run.id)).toMatchObject({
      status: 'error',
      counts: { pending: 0, ok: 0, error: 0 },
    });
  });

  it('SPEC-Q-300 WP-309d AC5 a route that lost its channels before the poll ends its run error', async () => {
    const world = await scheduledWorld();
    const run = await world.runs.runRoute(TENANT, ROUTE, ACTOR);
    await world.setChannel(null);
    await work(world);
    expect(world.lines).toContainEqual(expect.objectContaining({ message: 'ingest.no_channel' }));
    expect(await runOf(world, run.id)).toMatchObject({ status: 'error' });
  });
});

describe('WP-309d redelivered manual jobs', () => {
  async function queued(world: ScheduledWorld): Promise<{ runId: string; job: Job }> {
    const run = await world.runs.runRoute(TENANT, ROUTE, ACTOR);
    const [job] = ingestJobs(world);
    if (job === undefined) throw new Error('no ingest job');
    // The tests deliver the job themselves; the queued copy that `work` delivers later is a duplicate.
    return { runId: run.id, job };
  }

  const delivery = (job: Job, receiveCount: number): ReceivedJob => ({
    messageId: 'm-1',
    receiveCount,
    job,
  });

  it('NFR-09 WP-309d AC6 a redelivery after the seal polls nothing and acks', async () => {
    const world = await scheduledWorld();
    const { runId, job } = await queued(world);
    const { ingest } = workerHandlers(world.deps);
    expect(await ingest([delivery(job, 1)])).toEqual([]);
    await work(world);
    expect(await runOf(world, runId)).toMatchObject({ status: 'ok' });

    await world.drop('late.edi', SMALL);
    expect(await ingest([delivery(job, 2)])).toEqual([]);
    expect(await readdir(world.folders.in)).toEqual(['late.edi']);
    expect(world.jobs.filter(({ queue }) => queue === 'process')).toEqual([]);
  });

  it('NFR-09 REQ-CH-002 WP-309d AC6 a redelivery before the seal receives each file once into the run', async () => {
    const world = await scheduledWorld();
    await world.drop('a.edi', SMALL);
    const { runId, job } = await queued(world);
    const completions = countCompletions(world);
    // The first delivery died while it held the lease.
    const state = createChannelStateStore(world.adapters.tracking, world.adapters.clock, TENANT);
    await state.takeLease(CHANNEL, `${runId}.first`, 300);
    const { ingest } = workerHandlers(world.deps);

    expect(await ingest([delivery(job, 2)])).toEqual(['m-1']);
    expect(await runOf(world, runId)).toMatchObject({ status: 'running', open: true });

    world.adapters.clock.advanceSeconds(301);
    expect(await ingest([delivery(job, 3)])).toEqual([]);
    await work(world);
    // Once more, as a late duplicate of the message would.
    expect(await ingest([delivery(job, 4)])).toEqual([]);

    const files = world.jobs.filter(({ queue }) => queue === 'process');
    expect(files).toHaveLength(1);
    expect(files[0]?.job.runId).toBe(runId);
    expect(await runOf(world, runId)).toMatchObject({
      trigger: 'manual',
      status: 'ok',
      counts: { pending: 0, error: 0 },
    });
    expect(completions(runId)).toBe(1);
  });

  it('WP-309d a job whose run has another trigger is acked without a poll', async () => {
    const world = await scheduledWorld();
    await world.drop('a.edi', SMALL);
    const runId = '01900000-0000-7000-8000-0000000000e9';
    await world.adapters.tracking.createRun(TENANT, {
      id: runId,
      trigger: 'event',
      startedAt: world.adapters.clock.now().toISOString(),
    });
    const job: Job = {
      tenantId: TENANT,
      artifactId: CHANNEL,
      stage: 'received',
      attempt: 0,
      runId,
      traceparent: `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`,
    };
    const { ingest } = workerHandlers(world.deps);
    expect(await ingest([delivery(job, 1)])).toEqual([]);
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'ingest.unexpected_run', trigger: 'event' }),
    );
    expect(await readdir(world.folders.in)).toEqual(['a.edi']);
  });
});
