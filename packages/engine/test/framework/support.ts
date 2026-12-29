// Shared by the engine tests: a memory world with one leased-to-be parent artifact, a crash
// injector around its adapters and a stand-in for the WP-311 stuck-lease sweep.
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  MemoryJobQueue,
  MemorySecretStore,
  TestClock,
} from '@spur/adapters-local';
import { createChannelRegistry } from '@spur/channels';
import {
  childId,
  createChannelSettingsRegistry,
  type DocumentJob,
  SpurError,
  type Stage,
} from '@spur/domain';
import type {
  ArtifactEvent,
  CompiledConfig,
  JobHandler,
  QueueName,
  ReceivedJob,
  RunCounterShard,
} from '@spur/ports';
import { createQuickJsRuntime } from '@spur/script-runtime';
import type {
  EngineAdapters,
  EngineDeps,
  LogSink,
  StageDefinition,
  StageOutcome,
} from '../../src/index.ts';

export const TENANT = '01900000-0000-7000-8000-000000000001';
export const RUN = '01900000-0000-7000-8000-000000000002';
export const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
export const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`;

export interface LogLine extends Record<string, unknown> {
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface World {
  adapters: EngineAdapters & { queue: MemoryJobQueue; clock: TestClock };
  deps: EngineDeps;
  lines: LogLine[];
  metrics: Record<string, unknown>[];
}

export function emptyConfig(): CompiledConfig {
  return {
    tenantId: TENANT,
    version: 1,
    checksum: '',
    builtAt: '2026-12-23T00:00:00.000Z',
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
    channels: [],
  };
}

export async function createWorld(config: Partial<CompiledConfig> = {}): Promise<World> {
  const clock = new TestClock('2026-12-23T10:00:00.000Z');
  const configSnapshots = new MemoryConfigSnapshots();
  await configSnapshots.publish(TENANT, { ...emptyConfig(), ...config });
  const adapters = {
    clock,
    configSnapshots,
    blobs: new MemoryBlobStore({ clock }),
    queue: new MemoryJobQueue({ clock }),
    secrets: new MemorySecretStore(),
    tracking: createMemoryTrackingStore({ clock }),
    scripts: createQuickJsRuntime(),
  };
  const lines: LogLine[] = [];
  const metrics: Record<string, unknown>[] = [];
  const at =
    (level: LogLine['level']) =>
    (message: string, data: Record<string, unknown> = {}): void => {
      lines.push({ level, message, ...data });
    };
  const log: LogSink = { info: at('info'), warn: at('warn'), error: at('error') };
  const deps: EngineDeps = {
    adapters,
    channels: createChannelRegistry(createChannelSettingsRegistry()),
    log,
    metrics: (line) => void metrics.push(JSON.parse(line)),
  };
  return { adapters, deps, lines, metrics };
}

/** A queued inbound file at stage `received`. */
export async function newFile(world: World, id: string = randomUUID()): Promise<string> {
  await world.adapters.tracking.createArtifact(TENANT, {
    id,
    kind: 'file',
    direction: 'in',
    stage: 'received',
    runId: RUN,
  });
  return id;
}

export function jobFor(artifactId: string, over: Partial<DocumentJob> = {}): DocumentJob {
  return {
    tenantId: TENANT,
    artifactId,
    stage: 'received',
    attempt: 0,
    runId: RUN,
    traceparent: TRACEPARENT,
    ...over,
  };
}

export function received(job: unknown, receiveCount = 1, messageId = 'm1'): ReceivedJob {
  return { messageId, receiveCount, job: job as DocumentJob };
}

export function stage(
  run: StageDefinition['run'],
  at: Stage = 'received',
  queue: QueueName = 'process',
): StageDefinition {
  return { queue, stage: at, run };
}

/** Handlers for `pump`: one handler on `process`, nothing expected elsewhere. */
export function onProcess(handler: JobHandler): Record<QueueName, JobHandler> {
  const unexpected: JobHandler = async (batch) => batch.map((m) => m.messageId);
  return {
    ingest: unexpected,
    process: handler,
    flush: unexpected,
    deliver: unexpected,
    large: unexpected,
    webhook: unexpected,
  };
}

/** Pumps until the queues are quiet, moving the clock past the visibility timeout each round. */
export async function drain(world: World, handler: JobHandler, rounds = 8): Promise<void> {
  const { queue, clock } = world.adapters;
  for (let i = 0; i < rounds; i++) {
    while ((await queue.pump(onProcess(handler))) > 0);
    clock.advanceSeconds(queue.visibilityTimeoutSeconds + 1);
  }
}

export async function events(world: World, id: string): Promise<ArtifactEvent[]> {
  return (await world.adapters.tracking.listEvents(TENANT, id)).items;
}

export async function readObject(world: World, key: string): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of Readable.from(await world.adapters.blobs.get(key))) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The commit steps of REQ-ENG-005 as adapter calls, in order. */
export const COMMIT_STEPS = [
  'tracking.commitSideEffects',
  'blobs.put',
  'tracking.writeChildGroups',
  'queue.send',
  'tracking.completeStage',
] as const;
export type CommitStep = (typeof COMMIT_STEPS)[number];

/**
 * The world as one worker process sees it. The process dies right after its `nth` `step` call has
 * taken effect: that call and every later one throws, so it can neither commit nor clean up.
 */
export function crashAfter(
  world: World,
  step: `${'blobs' | 'tracking' | 'queue'}.${string}`,
  nth = 1,
): { deps: EngineDeps; calls: string[] } {
  let dead = false;
  let left = nth;
  const calls: string[] = [];
  const wrap = <T extends object>(port: string, target: T): T =>
    new Proxy(target, {
      get(object, name) {
        const member: unknown = Reflect.get(object, name);
        if (typeof member !== 'function') return member;
        return async (...args: unknown[]) => {
          if (dead) throw new Error('the process is dead');
          const call = `${port}.${String(name)}`;
          calls.push(call);
          const result: unknown = await member.apply(object, args);
          if (call === step && --left === 0) {
            dead = true;
            throw new Error(`crash after ${step}`);
          }
          return result;
        };
      },
    });
  const { blobs, tracking, queue } = world.adapters;
  const adapters = {
    ...world.adapters,
    blobs: wrap('blobs', blobs),
    tracking: wrap('tracking', tracking),
    queue: wrap('queue', queue),
  };
  return { deps: { ...world.deps, adapters }, calls };
}

/**
 * Makes the world's tracking store lose side-effect commits: the first `times` calls of
 * `commitSideEffects` for each artifact that `loses` picks throw `CONFLICT`, as when another job
 * moved a counter first, and commit nothing. Returns the conflicts thrown so far per artifact.
 */
export function loseSideEffectCommits(
  world: World,
  loses: (artifactId: string) => boolean,
  times: number,
): Map<string, number> {
  const { tracking } = world.adapters;
  const commit = tracking.commitSideEffects.bind(tracking);
  const thrown = new Map<string, number>();
  tracking.commitSideEffects = async (tenantId, artifactId, effects) => {
    const count = thrown.get(artifactId) ?? 0;
    if (count < times && loses(artifactId)) {
      thrown.set(artifactId, count + 1);
      throw new SpurError('CONFLICT', 'A counter moved', { details: { artifactId } });
    }
    return commit(tenantId, artifactId, effects);
  };
  return thrown;
}

/** What the WP-311 sweep does: expired leases go back to `queued` and their job is sent again. */
export async function sweepExpiredLeases(world: World): Promise<string[]> {
  const { tracking, clock, queue } = world.adapters;
  const swept: string[] = [];
  for (let shard = 0; shard < 16; shard++) {
    const page = await tracking.listExpiredLeases(
      shard as RunCounterShard,
      clock.now().toISOString(),
    );
    for (const a of page.items) {
      await tracking.transitionStatus(a.tenantId, a.id, {
        from: 'processing',
        to: 'queued',
        expectVersion: a.version,
      });
      await queue.send('process', [jobFor(a.id, { stage: a.stage })]);
      swept.push(a.id);
    }
  }
  return swept;
}

export const chunkKey = (parentId: string): string =>
  `t/${TENANT}/proc/2026/12/23/${parentId}/0.cdx`;

/**
 * A stage that uses every commit step: one chunk object, `count` children with a job each (as
 * chunk jobs), one counter allocation and an event. Its object has the same bytes on every run, as
 * a sound body's must (Q-272); with `vary` they differ from run to run.
 */
export function fanOut(
  count: number,
  { vary = false } = {},
): StageDefinition & { runs: () => number } {
  let runs = 0;
  return {
    ...stage(async ({ artifact, adapters, clock, childId: child }): Promise<StageOutcome> => {
      runs += 1;
      const made = await adapters.tracking.listCounterAllocations(TENANT, artifact.id);
      const last = (await adapters.tracking.getCounter(TENANT, 'icn')) ?? 0n;
      const ids = Array.from({ length: count }, (_, i) => child('parsed', i));
      return {
        payloads: [
          {
            key: chunkKey(artifact.id),
            body: Buffer.from(vary ? `written by run ${runs}` : `chunk of ${artifact.id}`),
            meta: { artifactId: artifact.id, contentType: 'application/octet-stream' },
          },
        ],
        children: [
          {
            artifacts: ids.map((id, i) => ({
              id,
              kind: 'document',
              direction: 'in',
              stage: 'parsed',
              runId: RUN,
              blob: { key: chunkKey(artifact.id), offset: i, length: 1 },
            })),
          },
        ],
        sideEffects: [
          {
            effects: {
              counters: [{ key: 'icn', callIndex: 0, value: made[0]?.value ?? last + 1n }],
              state: [],
            },
          },
        ],
        jobs: ids.map((artifactId, i) => ({
          queue: 'process',
          artifactId,
          stage: 'parsed',
          chunk: { index: i, offset: i, length: 1 },
        })),
        events: [{ at: clock.now().toISOString(), level: 'info', message: 'fanned out' }],
      };
    }),
    runs: () => runs,
  };
}

/** The children's stage: writes one object per child and counts its runs per artifact. */
export function childStage(): StageDefinition & { runs: Map<string, number> } {
  const runs = new Map<string, number>();
  return {
    ...stage(async ({ artifact }) => {
      runs.set(artifact.id, (runs.get(artifact.id) ?? 0) + 1);
      return {
        stage: 'translated',
        payloads: [
          {
            key: `t/${TENANT}/out/2026/12/23/${artifact.id}`,
            body: Buffer.from(`output of ${artifact.id}`),
            meta: { artifactId: artifact.id, contentType: 'text/plain' },
          },
        ],
      };
    }, 'parsed'),
    runs,
  };
}

/** Everything a finished fan-out leaves behind, without versions and times. */
export async function finalState(world: World, parentId: string, count: number) {
  const { tracking } = world.adapters;
  const ids = [
    parentId,
    ...Array.from({ length: count }, (_, i) => childId(parentId, 'parsed', i)),
  ];
  const artifacts = [];
  const objects: Record<string, string> = {};
  for (const id of ids) {
    const found = await tracking.getArtifact(TENANT, id);
    if (found === null) throw new Error(`missing artifact ${id}`);
    const { version: _v, createdAt: _c, updatedAt: _u, ...rest } = found;
    artifacts.push(rest);
    const key = id === parentId ? chunkKey(id) : `t/${TENANT}/out/2026/12/23/${id}`;
    objects[key] = await readObject(world, key);
  }
  return {
    artifacts,
    objects,
    links: (await tracking.listChildren(TENANT, parentId)).items,
    counter: await tracking.getCounter(TENANT, 'icn'),
    allocations: await tracking.listCounterAllocations(TENANT, parentId),
    deadLetters: world.adapters.queue.deadLetters('process'),
  };
}
