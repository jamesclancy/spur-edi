// Shared by the run tests: the whole flow on the memory adapters, from an inbound `localdir` channel
// through the section 10 mapping to outbound folders.
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryScheduleStore } from '@spur/adapters-local';
import { registerLocaldirChannel } from '@spur/channels';
import { asDocumentJob, type DocumentJob } from '@spur/domain';
import type {
  Artifact,
  CompiledChannel,
  CompiledConfig,
  JobHandler,
  QueueName,
  Run,
  RunCounts,
  TrackingStore,
} from '@spur/ports';
import { onTestFinished, vi } from 'vitest';
import {
  createEngineHandlers,
  createIngestHandler,
  createRunFunctions,
  type EngineDeps,
  type RunFunctions,
  syncSchedules,
} from '../../src/index.ts';
import { OUT_CHANNEL, outLeg } from '../envelope/support.ts';
import { TENANT, type World } from '../framework/support.ts';
import { artifact, CHANNEL, documentsOf, type Setup } from '../parse/support.ts';
import { incoming } from '../receive/support.ts';
import { bundle, publish, sampleSource, translateWorld } from '../translate/support.ts';

export const OTHER_CHANNEL = '01900000-0000-7000-8000-0000000000c3';
export const ACTOR = 'user-1';

export interface FlowWorld extends World {
  runs: RunFunctions;
  /** Folders of the inbound channel and of the two outbound ones. */
  folders: { in: string; out: string; other: string };
  /** Every job sent, in order. */
  jobs: { queue: QueueName; job: DocumentJob }[];
}

export interface FlowSetup extends Setup {
  /** Source of the mapping; the section 10 example by default. */
  mapping?: string;
  config?: Partial<CompiledConfig>;
}

const localdir = (
  id: string,
  direction: 'in' | 'out',
  folder: string,
  over: Partial<CompiledChannel> = {},
): CompiledChannel => ({
  id,
  code: `${direction}-${id.slice(-2)}`,
  name: id,
  direction,
  type: 'localdir',
  settings: { folder },
  timezone: 'UTC',
  archive: false,
  ...over,
});

export async function flowWorld({ mapping, config, ...setup }: FlowSetup = {}): Promise<FlowWorld> {
  const root = await mkdtemp(join(tmpdir(), 'spur-runs-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const folder = (name: string) => mkdtemp(join(root, name));
  const folders = {
    in: await folder('in'),
    out: await folder('out'),
    other: await folder('other'),
  };

  const source = mapping ?? sampleSource('edifact-orders-to-json');
  const world = await translateWorld(await bundle(source), setup);
  const { routes } = await world.adapters.configSnapshots.current(TENANT);
  await publish(world, {
    routes: routes.map((r) => ({ ...r, outbound: [outLeg()] })),
    channels: [
      localdir(CHANNEL, 'in', folders.in),
      localdir(OUT_CHANNEL, 'out', folders.out),
      localdir(OTHER_CHANNEL, 'out', folders.other),
    ],
    ...config,
  });
  registerLocaldirChannel(world.deps.channels);

  const jobs: FlowWorld['jobs'] = [];
  const { queue } = world.adapters;
  const send = queue.send.bind(queue);
  vi.spyOn(queue, 'send').mockImplementation(async (name, batch, opts) => {
    await send(name, batch, opts);
    jobs.push(...batch.map((job) => ({ queue: name, job: asDocumentJob(job) })));
  });
  return { ...world, folders, jobs, runs: createRunFunctions(world.deps) };
}

/** Receives a file as an event source does; returns its artifact. */
export async function push(world: FlowWorld, body: string, name = 'orders.edi'): Promise<Artifact> {
  const { channels } = await world.adapters.configSnapshots.current(TENANT);
  const channel = channels.find((c) => c.id === CHANNEL) as CompiledChannel;
  const runId = crypto.randomUUID();
  const { artifactId } = await world.runs.eventSink.receive(TENANT, channel, incoming(body, name), {
    runId,
  });
  return artifact(world, artifactId);
}

/** The handlers a worker serves: the stages, and polls on the `ingest` queue (WP-309b). */
export const workerHandlers = (deps: EngineDeps): Record<QueueName, JobHandler> => ({
  ...createEngineHandlers(deps),
  ingest: createIngestHandler(deps),
});

/** Runs every queue until nothing is due. */
export async function work(world: World, deps: EngineDeps = world.deps): Promise<void> {
  const handlers = workerHandlers(deps);
  while ((await world.adapters.queue.pump(handlers)) > 0);
}

export async function pushAndWork(world: FlowWorld, body: string): Promise<Artifact> {
  const { id } = await push(world, body);
  await work(world);
  return artifact(world, id);
}

/** The files under an artifact at any depth, and the documents, parents first. */
export async function descendants(world: World, id: string): Promise<Artifact[]> {
  const children = await documentsOf(world, id);
  const below = await Promise.all(children.map((c) => descendants(world, c.id)));
  return children.flatMap((c, i) => [c, ...(below[i] ?? [])]);
}

export const atStage = (artifacts: Artifact[], stage: Artifact['stage']): Artifact[] =>
  artifacts.filter((a) => a.stage === stage);

export async function runOf(world: World, id: string): Promise<Run & { counts: RunCounts }> {
  const { tracking } = world.adapters;
  const run = await tracking.getRun(TENANT, id);
  if (run === null) throw new Error(`missing run ${id}`);
  return { ...run, counts: await tracking.getRunCounts(TENANT, id) };
}

/** The content of every file in a folder, by name. */
export async function filesIn(folder: string): Promise<Record<string, string>> {
  const names = (await readdir(folder)).sort();
  const contents = await Promise.all(names.map((n) => readFile(join(folder, n), 'utf8')));
  return Object.fromEntries(names.map((n, i) => [n, contents[i] ?? '']));
}

export interface ScheduledWorld extends FlowWorld {
  schedules: MemoryScheduleStore;
  /** The inbound channel as last published. */
  channel: CompiledChannel;
  /** Writes a file into the inbound folder, old enough to be picked up by the next poll. */
  drop(name: string, body: string): Promise<void>;
  /** Publishes the inbound channel with these changes and syncs the schedules. */
  setChannel(over: Partial<CompiledChannel> | null): Promise<void>;
}

/** Settings of the polled inbound channel: no minimum age, files deleted after the store commits. */
export const POLL_SETTINGS = { minAgeSeconds: 0, postAction: 'delete' } as const;

/** A flow world whose inbound `localdir` channel is polled every five minutes. */
export async function scheduledWorld(
  setup: FlowSetup & { tracking?: (clock: World['adapters']['clock']) => TrackingStore } = {},
): Promise<ScheduledWorld> {
  const { tracking, ...rest } = setup;
  const world = await flowWorld(rest);
  if (tracking !== undefined) world.adapters.tracking = tracking(world.adapters.clock);
  const schedules = new MemoryScheduleStore();
  const scheduled: ScheduledWorld = {
    ...world,
    runs: createRunFunctions(world.deps),
    schedules,
    channel: {
      id: CHANNEL,
      code: 'in-c1',
      name: CHANNEL,
      direction: 'in',
      type: 'localdir',
      settings: { folder: world.folders.in, ...POLL_SETTINGS },
      scheduleCron: '*/5 * * * *',
      timezone: 'UTC',
      archive: false,
    },
    async drop(name, body) {
      const path = join(world.folders.in, name);
      await writeFile(path, body);
      const old = new Date(world.adapters.clock.now().getTime() - 3_600_000);
      await utimes(path, old, old);
    },
    async setChannel(over) {
      const config = await world.adapters.configSnapshots.current(TENANT);
      const others = config.channels.filter((c) => c.id !== CHANNEL);
      if (over !== null) scheduled.channel = { ...scheduled.channel, ...over };
      await world.adapters.configSnapshots.publish(TENANT, {
        ...config,
        version: config.version + 1,
        channels: over === null ? others : [scheduled.channel, ...others],
      });
      const { tracking: store } = world.adapters;
      await syncSchedules(
        { schedules, tracking: store, log: world.deps.log },
        TENANT,
        await world.adapters.configSnapshots.current(TENANT),
      );
    },
  };
  await scheduled.setChannel({});
  return scheduled;
}

/** Sends what the channel's schedule sends at one tick, as EventBridge Scheduler or node-cron does. */
export async function tick(world: ScheduledWorld): Promise<void> {
  const [entry] = world.schedules.list();
  if (entry === undefined) throw new Error('no schedule');
  await world.adapters.queue.send('ingest', [entry.target]);
}

/** The runs that the jobs sent so far name, without the schedule's own placeholder run. */
export function runIdsOf(world: ScheduledWorld): string[] {
  const target = world.schedules.list()[0]?.target;
  const placeholder = target === undefined ? undefined : asDocumentJob(target).runId;
  return [...new Set(world.jobs.map(({ job }) => job.runId))].filter((id) => id !== placeholder);
}
