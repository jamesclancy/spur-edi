// WP-311 AC1, AC2, AC4 and AC4a: the stuck-lease sweep over GSI3 (REQ-ENG-005, Q-257, Q-259).
import { childId, type JobChunk } from '@spur/domain';
import type { Artifact, NewArtifact, TrackingStore } from '@spur/ports';
import { LEASE_SHARDS, leaseShard } from '@spur/tracking';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createQueueHandler,
  type EngineDeps,
  LEASE_SECONDS,
  LEASE_SHARD_IDS,
  type LeaseSweepDeps,
  queueOfStage,
  type StageDefinition,
  sweepExpiredLeases,
} from '../../src/index.ts';
import {
  childStage,
  crashAfter,
  createWorld,
  drain,
  fanOut,
  finalState,
  jobFor,
  newFile,
  onProcess,
  RUN,
  stage,
  TENANT,
  type World,
} from '../framework/support.ts';
import { type Sent, sweepDeps } from './support.ts';

const PARENT = '01900000-0000-7000-8000-00000000000b';
const CHILDREN = 12;

let world: World;
beforeEach(async () => {
  world = await createWorld();
});

const worker = (deps: EngineDeps, ...stages: StageDefinition[]) =>
  createQueueHandler('process', stages, deps);

const read = async (id: string): Promise<Artifact> =>
  (await world.adapters.tracking.getArtifact(TENANT, id)) as Artifact;

/** Runs the parent's job in a process that dies right after `step` took effect. */
async function crash(step: string, parent: StageDefinition, id = PARENT): Promise<void> {
  await world.adapters.queue.send('process', [jobFor(id)]);
  const { deps } = crashAfter(world, step as `tracking.${string}`);
  await world.adapters.queue.pump(onProcess(worker(deps, parent)));
}

async function uninterrupted() {
  const clean = await createWorld();
  await newFile(clean, PARENT);
  await clean.adapters.queue.send('process', [jobFor(PARENT)]);
  await drain(clean, worker(clean.deps, fanOut(CHILDREN), childStage()));
  return finalState(clean, PARENT, CHILDREN);
}

const now = () => world.adapters.clock.now();

/** The sweep's tracking calls, bound to the store, so that a test can replace one of them. */
const bound = (tracking: TrackingStore): LeaseSweepDeps['tracking'] => ({
  listExpiredLeases: tracking.listExpiredLeases.bind(tracking),
  transitionStatus: tracking.transitionStatus.bind(tracking),
  takeLease: tracking.takeLease.bind(tracking),
});

describe('stuck leases', () => {
  it('REQ-ENG-005 NFR-09 AC1 a process job killed after its lease is requeued once the lease expires and completes without duplicate children', async () => {
    await newFile(world, PARENT);
    const parent = fanOut(CHILDREN);
    const children = childStage();
    await crash('tracking.takeLease', parent);
    expect(await read(PARENT)).toMatchObject({ status: 'processing', runId: RUN });

    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    const sent: Sent[] = [];
    expect(await sweepExpiredLeases(sweepDeps(world, sent), now())).toEqual({
      requeued: 1,
      skipped: 0,
      unroutable: 0,
    });
    expect(await read(PARENT)).toMatchObject({ status: 'queued' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      queue: 'process',
      job: { tenantId: TENANT, artifactId: PARENT, stage: 'received', attempt: 0, runId: RUN },
    });
    expect(sent[0]?.job.chunk).toBeUndefined();

    await drain(world, worker(world.deps, parent, children));
    expect(await read(PARENT)).toMatchObject({ status: 'ok' });
    expect(await finalState(world, PARENT, CHILDREN)).toEqual(await uninterrupted());
    expect(parent.runs()).toBe(1);
    expect([...children.runs.values()]).toEqual(Array(CHILDREN).fill(1));
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'housekeeping.leases_swept', requeued: 1 }),
    );
  });

  it('REQ-ENG-005 CR-031 AC1 the job takes its run from the artifact', async () => {
    const other = '01900000-0000-7000-8000-0000000000aa';
    await world.adapters.tracking.createArtifact(TENANT, {
      id: PARENT,
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: other,
    });
    await world.adapters.tracking.takeLease(TENANT, PARENT, { stage: 'received' }, LEASE_SECONDS);
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    const sent: Sent[] = [];
    await sweepExpiredLeases(sweepDeps(world, sent), now());
    expect(sent.map((s) => s.job.runId)).toEqual([other]);
  });

  it('REQ-ENG-003 AC2 an item whose lease has not expired is left alone', async () => {
    await newFile(world, PARENT);
    await crash('tracking.takeLease', fanOut(1));
    const before = await read(PARENT);
    world.adapters.clock.advanceSeconds(LEASE_SECONDS - 1);
    const sent: Sent[] = [];
    expect(await sweepExpiredLeases(sweepDeps(world, sent), now())).toEqual({
      requeued: 0,
      skipped: 0,
      unroutable: 0,
    });
    expect(sent).toEqual([]);
    expect(await read(PARENT)).toEqual(before);
  });

  it('REQ-ENG-003 AC2 two overlapping sweeps re-send each expired item once', async () => {
    const ids = [PARENT, await newFile(world), await newFile(world)];
    await world.adapters.tracking.createArtifact(TENANT, {
      id: PARENT,
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: RUN,
    });
    for (const id of ids) {
      await world.adapters.tracking.takeLease(TENANT, id, { stage: 'received' }, LEASE_SECONDS);
    }
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    const sent: Sent[] = [];
    let second: Promise<unknown> | undefined;
    const { tracking } = world.adapters;
    // The first sweep reads its first non-empty page, then the second sweep runs to its end before
    // the first goes on: the first works from a stale page and finds the later shards empty.
    const stale: LeaseSweepDeps['tracking'] = {
      ...bound(tracking),
      async listExpiredLeases(...args) {
        const page = await tracking.listExpiredLeases(...args);
        if (page.items.length > 0) {
          second ??= sweepExpiredLeases(sweepDeps(world, sent), now());
          await second;
        }
        return page;
      },
    };
    const first = await sweepExpiredLeases({ ...sweepDeps(world, sent), tracking: stale }, now());
    expect(await second).toEqual({ requeued: 3, skipped: 0, unroutable: 0 });
    expect(first.requeued).toBe(0);
    expect(first.skipped).toBeGreaterThan(0);
    expect(sent.map((s) => s.job.artifactId).sort()).toEqual([...ids].sort());
    for (const id of ids) expect((await read(id)).status).toBe('queued');
  });

  it('REQ-ENG-003 AC2 a redelivered job that took the expired lease first wins over the sweep', async () => {
    await newFile(world, PARENT);
    await world.adapters.tracking.takeLease(TENANT, PARENT, { stage: 'received' }, LEASE_SECONDS);
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    const { tracking } = world.adapters;
    const raced: LeaseSweepDeps['tracking'] = {
      ...bound(tracking),
      async listExpiredLeases(...args) {
        const page = await tracking.listExpiredLeases(...args);
        for (const item of page.items) {
          await tracking.takeLease(TENANT, item.id, { stage: item.stage }, LEASE_SECONDS);
        }
        return page;
      },
    };
    const sent: Sent[] = [];
    expect(await sweepExpiredLeases({ ...sweepDeps(world, sent), tracking: raced }, now())).toEqual(
      { requeued: 0, skipped: 1, unroutable: 0 },
    );
    expect(sent).toEqual([]);
    expect((await read(PARENT)).status).toBe('processing');
  });

  it('REQ-ENG-009 AC2 jobs go out in batches of at most 10, one queue per stage', async () => {
    const { tracking } = world.adapters;
    const lease = async (fields: NewArtifact) => {
      await tracking.createArtifact(TENANT, fields);
      await tracking.takeLease(TENANT, fields.id, { stage: fields.stage }, LEASE_SECONDS);
    };
    const files = Array.from({ length: 23 }, (_, i) => childId(PARENT, 'received', i));
    for (const id of files) {
      await lease({ id, kind: 'file', direction: 'in', stage: 'received', runId: RUN });
    }
    const enveloped = childId(PARENT, 'enveloped', 0);
    await lease({ id: enveloped, kind: 'file', direction: 'out', stage: 'enveloped', runId: RUN });
    const merged = childId(PARENT, 'translated', 0);
    await lease({ id: merged, kind: 'file', direction: 'out', stage: 'translated', runId: RUN });
    const document = childId(PARENT, 'translated', 1);
    await lease({
      id: document,
      kind: 'document',
      direction: 'out',
      stage: 'translated',
      runId: RUN,
    });
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);

    const batches: { queue: string; size: number }[] = [];
    const sent: Sent[] = [];
    const deps = sweepDeps(world, sent);
    const counting = {
      ...deps,
      queue: {
        send: async (...args: Parameters<typeof deps.queue.send>) => {
          batches.push({ queue: args[0], size: args[1].length });
          await deps.queue.send(...args);
        },
      },
    };
    expect((await sweepExpiredLeases(counting, now())).requeued).toBe(26);
    expect(Math.max(...batches.map((b) => b.size))).toBeLessThanOrEqual(10);
    const queueOf = (id: string) => sent.find((s) => s.job.artifactId === id)?.queue;
    expect(queueOf(enveloped)).toBe('deliver');
    expect(queueOf(merged)).toBe('flush');
    expect(queueOf(document)).toBe('process');
    expect(new Set(files.map(queueOf))).toEqual(new Set(['process']));
    expect(sent.find((s) => s.job.artifactId === enveloped)?.job.stage).toBe('enveloped');
  });

  it('REQ-ENG-005 AC2 an item at a stage no queue serves is left processing and logged', async () => {
    const { tracking } = world.adapters;
    const fields = { kind: 'file', direction: 'out', stage: 'sent' } as const;
    expect(queueOfStage(fields as Artifact)).toBeUndefined();
    await tracking.createArtifact(TENANT, { id: PARENT, runId: RUN, ...fields });
    await tracking.takeLease(TENANT, PARENT, { stage: 'sent' }, LEASE_SECONDS);
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    const sent: Sent[] = [];
    expect(await sweepExpiredLeases(sweepDeps(world, sent), now())).toEqual({
      requeued: 0,
      skipped: 0,
      unroutable: 1,
    });
    expect(sent).toEqual([]);
    expect((await read(PARENT)).status).toBe('processing');
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'housekeeping.lease_unroutable', artifactId: PARENT }),
    );
  });

  it('REQ-ENG-005 AC2 a failed send leases the unsent items again, so the next sweep finds them', async () => {
    await newFile(world, PARENT);
    await world.adapters.tracking.takeLease(TENANT, PARENT, { stage: 'received' }, LEASE_SECONDS);
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    const failing = {
      ...sweepDeps(world),
      queue: {
        send: async () => {
          throw new Error('queue down');
        },
      },
    };
    await expect(sweepExpiredLeases(failing, now())).rejects.toThrow('queue down');
    expect((await read(PARENT)).status).toBe('processing');
    world.adapters.clock.advanceSeconds(2);
    const sent: Sent[] = [];
    expect((await sweepExpiredLeases(sweepDeps(world, sent), now())).requeued).toBe(1);
    expect(sent.map((s) => s.job.artifactId)).toEqual([PARENT]);
  });
});

/** One child id of PARENT per stage given, all in one GSI3 shard, so that one page holds them. */
function sameShard(stages: readonly ('received' | 'enveloped')[]): string[] {
  const ids: string[] = [];
  const shard = leaseShard(childId(PARENT, stages[0] as 'received', 0));
  for (let i = 0; ids.length < stages.length; i++) {
    const id = childId(PARENT, stages[ids.length] as 'received', i);
    if (leaseShard(id) === shard) ids.push(id);
  }
  return ids;
}

/** Creates expired `processing` items on one GSI3 page: inbound at `received`, outbound at `enveloped`. */
async function expiredOnOnePage(stages: readonly ('received' | 'enveloped')[]): Promise<string[]> {
  const { tracking } = world.adapters;
  const ids = sameShard(stages);
  for (const [i, id] of ids.entries()) {
    const at = stages[i] as 'received' | 'enveloped';
    const direction = at === 'received' ? 'in' : 'out';
    await tracking.createArtifact(TENANT, { id, kind: 'file', direction, stage: at, runId: RUN });
    await tracking.takeLease(TENANT, id, { stage: at }, LEASE_SECONDS);
  }
  world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
  return ids;
}

describe('sweep failures', () => {
  it('REQ-ENG-005 AC2 the sweep pages every store lease shard', () => {
    expect(LEASE_SHARD_IDS).toEqual(Array.from({ length: LEASE_SHARDS }, (_, i) => i));
  });

  it('REQ-ENG-005 AC2 a send failure on one queue leaves no item of another queue on the page without a job', async () => {
    const ids = await expiredOnOnePage(['received', 'enveloped']);
    const deps = sweepDeps(world);
    const sent: Sent[] = [];
    const failed: string[] = [];
    const firstQueueDown = {
      ...deps,
      queue: {
        send: async (...args: Parameters<typeof deps.queue.send>) => {
          if (failed.length === 0) {
            failed.push(args[0]);
            throw new Error('queue down');
          }
          for (const job of args[1]) sent.push({ queue: args[0], job });
          await deps.queue.send(...args);
        },
      },
    };
    await expect(sweepExpiredLeases(firstQueueDown, now())).rejects.toThrow('queue down');
    // The other queue's item went out; the failed queue's item is processing on a short lease.
    expect(sent).toHaveLength(1);
    expect(sent[0]?.queue).not.toBe(failed[0]);
    const statuses = await Promise.all(ids.map(async (id) => (await read(id)).status));
    expect(statuses.sort()).toEqual(['processing', 'queued']);

    world.adapters.clock.advanceSeconds(2);
    const later: Sent[] = [];
    expect((await sweepExpiredLeases(sweepDeps(world, later), now())).requeued).toBe(1);
    expect(later.map((s) => s.queue)).toEqual(failed);
    expect([...sent, ...later].map((s) => s.job.artifactId).sort()).toEqual([...ids].sort());
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'housekeeping.lease_send_failed', queue: failed[0] }),
    );
  });

  it('REQ-ENG-005 AC2 a store error on one move still sends the items already moved on the page', async () => {
    const ids = await expiredOnOnePage(['received', 'received', 'received']);
    const { tracking } = world.adapters;
    let calls = 0;
    let failedId: string | undefined;
    const faulty: LeaseSweepDeps['tracking'] = {
      ...bound(tracking),
      async transitionStatus(tenantId, id, change) {
        calls += 1;
        if (calls === 2) {
          failedId = id;
          throw new Error('throttled');
        }
        return tracking.transitionStatus(tenantId, id, change);
      },
    };
    const sent: Sent[] = [];
    await expect(
      sweepExpiredLeases({ ...sweepDeps(world, sent), tracking: faulty }, now()),
    ).rejects.toThrow('throttled');
    const others = ids.filter((id) => id !== failedId);
    expect(sent.map((s) => s.job.artifactId).sort()).toEqual([...others].sort());
    for (const id of others) expect((await read(id)).status).toBe('queued');
    expect((await read(failedId as string)).status).toBe('processing');
    expect(world.lines).toContainEqual(
      expect.objectContaining({
        message: 'housekeeping.lease_requeue_failed',
        artifactId: failedId,
      }),
    );

    const later: Sent[] = [];
    expect((await sweepExpiredLeases(sweepDeps(world, later), now())).requeued).toBe(1);
    expect(later.map((s) => s.job.artifactId)).toEqual([failedId]);
  });
});

describe('lost sends', () => {
  it('REQ-ENG-005 Q-257 AC4 a process job crashed after sending its children and before its flip is re-run to ok, its children processed once', async () => {
    await newFile(world, PARENT);
    const parent = fanOut(CHILDREN);
    const children = childStage();
    // Two batch sends: the crash comes after the second, so every child job is out.
    const { deps } = crashAfter(world, 'queue.send', 2);
    await world.adapters.queue.send('process', [jobFor(PARENT)]);
    await world.adapters.queue.pump(onProcess(worker(deps, parent)));
    expect(await read(PARENT)).toMatchObject({ status: 'processing' });

    const healthy = worker(world.deps, parent, children);
    await drain(world, healthy, 2);
    expect(children.runs.size).toBe(CHILDREN);
    expect((await sweepExpiredLeases(sweepDeps(world), now())).requeued).toBe(0);

    world.adapters.clock.advanceSeconds(LEASE_SECONDS);
    const sent: Sent[] = [];
    expect((await sweepExpiredLeases(sweepDeps(world, sent), now())).requeued).toBe(1);
    expect(sent.map((s) => s.job.artifactId)).toEqual([PARENT]);
    await drain(world, healthy);

    expect(await read(PARENT)).toMatchObject({ status: 'ok' });
    expect(parent.runs()).toBe(2);
    expect([...children.runs.values()]).toEqual(Array(CHILDREN).fill(1));
    expect(await finalState(world, PARENT, CHILDREN)).toEqual(await uninterrupted());
  });
});

describe('chunk jobs', () => {
  it('REQ-ENG-008 Q-259 AC4a a chunk job killed after its lease is re-sent with the same chunk, and only that chunk runs again', async () => {
    const { tracking } = world.adapters;
    await newFile(world, PARENT);
    const chunks: JobChunk[] = [
      { index: 0, offset: 0, length: 40 },
      { index: 1, offset: 40, length: 25 },
    ];
    const key = `t/${TENANT}/raw/2026/12/23/${PARENT}`;
    const ids = chunks.map((c) => childId(PARENT, 'received', c.index));
    await tracking.writeChildren(
      TENANT,
      PARENT,
      chunks.map((c, i) => ({
        id: ids[i] as string,
        kind: 'file',
        direction: 'in',
        stage: 'received',
        runId: RUN,
        blob: { key, offset: c.offset, length: c.length },
      })),
    );
    const runs: { artifactId: string; chunk: JobChunk | undefined }[] = [];
    const chunkStage = stage(async ({ artifact, job }) => {
      runs.push({ artifactId: artifact.id, chunk: job.chunk });
      return {};
    });
    const [first, second] = ids as [string, string];
    // Chunk 0 runs to its end; chunk 1's process dies after taking its lease.
    await worker(
      world.deps,
      chunkStage,
    )([{ messageId: 'c0', receiveCount: 1, job: jobFor(first, { chunk: chunks[0] }) }]);
    const { deps } = crashAfter(world, 'tracking.takeLease');
    await worker(
      deps,
      chunkStage,
    )([{ messageId: 'c1', receiveCount: 1, job: jobFor(second, { chunk: chunks[1] }) }]);
    expect((await read(second)).status).toBe('processing');

    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    const sent: Sent[] = [];
    expect((await sweepExpiredLeases(sweepDeps(world, sent), now())).requeued).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.job).toMatchObject({ artifactId: second, runId: RUN, chunk: chunks[1] });

    runs.length = 0;
    await drain(world, worker(world.deps, chunkStage));
    expect(runs).toEqual([{ artifactId: second, chunk: chunks[1] }]);
    expect((await read(first)).status).toBe('ok');
    expect((await read(second)).status).toBe('ok');
  });
});
