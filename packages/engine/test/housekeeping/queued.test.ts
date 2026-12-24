// WP-311c: the queued safety net over GSI5 (CR-035). AC5 to AC9, AC11 to AC13 on the framework world;
// AC4 and AC10 through the run flow and the merge world.
import { childId } from '@spur/domain';
import type { Artifact, NewArtifact, TrackingStore } from '@spur/ports';
import { QUEUED_SHARDS } from '@spur/tracking';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  CLAIM_SECONDS,
  createQueueHandler,
  QUEUED_SHARD_IDS,
  type QueuedSweepDeps,
  REQUEUE_DELAY_SECONDS,
  STALE_QUEUED_SECONDS,
  sweepExpiredLeases,
  sweepStaleQueued,
} from '../../src/index.ts';
import {
  crashAfter,
  createWorld,
  drain,
  jobFor,
  newFile,
  onProcess,
  RUN,
  stage,
  TENANT,
  type World,
} from '../framework/support.ts';
import { queuedDeps, type Sent, sweepDeps } from './support.ts';

const ID = '01900000-0000-7000-8000-00000000000c';

let world: World;
beforeEach(async () => {
  world = await createWorld();
});

const now = () => world.adapters.clock.now();
const read = async (id: string): Promise<Artifact> =>
  (await world.adapters.tracking.getArtifact(TENANT, id)) as Artifact;
const stale = () => world.adapters.clock.advanceSeconds(STALE_QUEUED_SECONDS + 1);

/** A `process` worker whose stage counts its runs per artifact and ends each one ok. */
function countingWorker(deps = world.deps) {
  const runs = new Map<string, number>();
  const handler = createQueueHandler(
    'process',
    [
      stage(async ({ artifact }) => {
        runs.set(artifact.id, (runs.get(artifact.id) ?? 0) + 1);
        return {};
      }),
    ],
    deps,
  );
  return { handler, runs };
}

/** The sweep's tracking calls, bound to the store, so that a test can replace one of them. */
const bound = (tracking: TrackingStore): QueuedSweepDeps['tracking'] => ({
  listStaleQueued: tracking.listStaleQueued.bind(tracking),
  transitionStatus: tracking.transitionStatus.bind(tracking),
  takeLease: tracking.takeLease.bind(tracking),
});

const none = { resent: 0, skipped: 0, unroutable: 0 };

describe('the queued sweep', () => {
  it('CR-035 AC5 REQ-ENG-005 a job lost after a released lease is re-sent and the item is processed once', async () => {
    const { tracking } = world.adapters;
    await newFile(world, ID);
    // The handler released its lease to `queued` for a redelivery that never comes (dead-letter).
    const lease = (await tracking.takeLease(TENANT, ID, { stage: 'received' }, 300)) as Artifact;
    await tracking.transitionStatus(TENANT, ID, {
      from: 'processing',
      to: 'queued',
      expectVersion: lease.version,
    });
    stale();
    const sent: Sent[] = [];
    expect(await sweepStaleQueued(queuedDeps(world, sent), now())).toEqual({ ...none, resent: 1 });
    expect(sent).toEqual([
      {
        queue: 'process',
        job: expect.objectContaining({
          tenantId: TENANT,
          artifactId: ID,
          stage: 'received',
          attempt: 0,
          runId: RUN,
        }),
        delaySeconds: REQUEUE_DELAY_SECONDS,
      },
    ]);
    expect(await read(ID)).toMatchObject({ status: 'queued' });
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'housekeeping.queued_swept', resent: 1 }),
    );

    const { handler, runs } = countingWorker();
    await drain(world, handler);
    expect(await read(ID)).toMatchObject({ status: 'ok' });
    expect([...runs.values()]).toEqual([1]);
    // The move put the item back in GSI5 with a fresh time: the next sweep leaves it alone.
    expect(await sweepStaleQueued(queuedDeps(world), now())).toEqual(none);
  });

  it('CR-035 Q-259 a chunk artifact is re-sent with its chunk', async () => {
    const { tracking } = world.adapters;
    const parent = await newFile(world);
    const chunk = childId(parent, 'received', 1);
    await tracking.writeChildren(TENANT, parent, [
      {
        id: chunk,
        kind: 'file',
        direction: 'in',
        stage: 'received',
        runId: RUN,
        blob: { key: 'k', offset: 100, length: 50 },
      },
    ]);
    await tracking.completeStage(TENANT, parent, {
      status: 'ok',
      expectVersion: (await tracking.takeLease(TENANT, parent, { stage: 'received' }, 60))
        ?.version as number,
    });
    stale();
    const sent: Sent[] = [];
    await sweepStaleQueued(queuedDeps(world, sent), now());
    expect(sent.map((s) => s.job.artifactId)).toEqual([chunk]);
    expect(sent[0]?.job.chunk).toEqual({ index: 1, offset: 100, length: 50 });
  });

  it('CR-035 AC9 an item queued for less than STALE_QUEUED_SECONDS is never claimed', async () => {
    await newFile(world, ID);
    const before = await read(ID);
    world.adapters.clock.advanceSeconds(STALE_QUEUED_SECONDS);
    const sent: Sent[] = [];
    expect(await sweepStaleQueued(queuedDeps(world, sent), now())).toEqual(none);
    expect(sent).toEqual([]);
    expect(await read(ID)).toEqual(before);
  });

  it('CR-035 AC9 an item whose job chain is alive is never claimed: each re-delay refreshes its time', async () => {
    const { tracking } = world.adapters;
    await newFile(world, ID);
    const sent: Sent[] = [];
    // A deliver backoff or a window re-delay: the stage takes the lease and goes back to `queued`
    // with a delayed job, every 900 seconds.
    for (let step = 0; step < 4; step++) {
      world.adapters.clock.advanceSeconds(900);
      const lease = (await tracking.takeLease(TENANT, ID, { stage: 'received' }, 60)) as Artifact;
      await tracking.transitionStatus(TENANT, ID, {
        from: 'processing',
        to: 'queued',
        expectVersion: lease.version,
      });
      world.adapters.clock.advanceSeconds(900);
      expect(await sweepStaleQueued(queuedDeps(world, sent), now())).toEqual(none);
    }
    expect(sent).toEqual([]);
  });

  it('CR-035 AC11 a stale item at a stage no queue serves is counted unroutable, logged, left queued and never sent', async () => {
    const { tracking } = world.adapters;
    await tracking.createArtifact(TENANT, {
      id: ID,
      kind: 'file',
      direction: 'out',
      stage: 'sent',
      runId: RUN,
    });
    stale();
    const sent: Sent[] = [];
    expect(await sweepStaleQueued(queuedDeps(world, sent), now())).toEqual({
      ...none,
      unroutable: 1,
    });
    expect(sent).toEqual([]);
    expect(await read(ID)).toMatchObject({ status: 'queued', version: 1 });
    expect(world.lines).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        message: 'housekeeping.queued_unroutable',
        artifactId: ID,
      }),
    );
  });

  it('CR-035 AC6 REQ-ENG-003 two overlapping queued sweeps send each stale item once; the other counts it skipped', async () => {
    const ids = [ID, await newFile(world), await newFile(world)];
    await newFile(world, ID);
    stale();
    const sent: Sent[] = [];
    let second: Promise<unknown> | undefined;
    const { tracking } = world.adapters;
    // The first sweep reads its first non-empty page, then the second runs to its end.
    const racing: QueuedSweepDeps['tracking'] = {
      ...bound(tracking),
      async listStaleQueued(...args) {
        const page = await tracking.listStaleQueued(...args);
        if (page.items.length > 0) {
          second ??= sweepStaleQueued(queuedDeps(world, sent), now());
          await second;
        }
        return page;
      },
    };
    const first = await sweepStaleQueued({ ...queuedDeps(world, sent), tracking: racing }, now());
    expect(await second).toEqual({ ...none, resent: 3 });
    expect(first.resent).toBe(0);
    expect(first.skipped).toBeGreaterThan(0);
    expect(sent.map((s) => s.job.artifactId).sort()).toEqual([...ids].sort());

    const { handler, runs } = countingWorker();
    await drain(world, handler);
    for (const id of ids) expect((await read(id)).status).toBe('ok');
    expect([...runs.values()]).toEqual([1, 1, 1]);
  });

  it('CR-035 AC7 REQ-ENG-003 a late original job that arrives while the sweep holds its claim is dropped; the item runs once', async () => {
    await newFile(world, ID);
    stale();
    const { handler, runs } = countingWorker();
    const deps = queuedDeps(world);
    const late = {
      ...deps,
      queue: {
        send: async (...args: Parameters<typeof deps.queue.send>) => {
          // The original job arrives now, while the item is `processing` on the sweep's claim.
          await world.adapters.queue.send('process', [jobFor(ID)]);
          await world.adapters.queue.pump(onProcess(handler));
          expect(runs.size).toBe(0);
          await deps.queue.send(...args);
        },
      },
    };
    expect((await sweepStaleQueued(late, now())).resent).toBe(1);
    await drain(world, handler);
    expect(await read(ID)).toMatchObject({ status: 'ok' });
    expect([...runs.values()]).toEqual([1]);
  });

  it("CR-035 AC7 REQ-ENG-003 a late original job that arrives after the sweep's move races the sweep's job; the item runs once", async () => {
    await newFile(world, ID);
    stale();
    expect((await sweepStaleQueued(queuedDeps(world), now())).resent).toBe(1);
    expect(await read(ID)).toMatchObject({ status: 'queued' });
    await world.adapters.queue.send('process', [jobFor(ID)]);
    world.adapters.clock.advanceSeconds(REQUEUE_DELAY_SECONDS);
    const { handler, runs } = countingWorker();
    await drain(world, handler);
    expect(await read(ID)).toMatchObject({ status: 'ok' });
    expect([...runs.values()]).toEqual([1]);
  });

  it('CR-035 AC12 a send that throws leaves the claimed items processing under a short lease for the stuck-lease sweep', async () => {
    await newFile(world, ID);
    stale();
    const failing = {
      ...queuedDeps(world),
      queue: {
        send: async () => {
          throw new Error('queue down');
        },
      },
    };
    await expect(sweepStaleQueued(failing, now())).rejects.toThrow('queue down');
    const claimed = await read(ID);
    expect(claimed.status).toBe('processing');
    expect(Date.parse(claimed.leaseUntil as string) - now().getTime()).toBe(CLAIM_SECONDS * 1000);
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'housekeeping.queued_send_failed', queue: 'process' }),
    );
    // Out of GSI5, so the next queued sweep does not see it; the stuck-lease sweep does.
    expect(await sweepStaleQueued(queuedDeps(world), now())).toEqual(none);
    world.adapters.clock.advanceSeconds(CLAIM_SECONDS + 1);
    const sent: Sent[] = [];
    expect((await sweepExpiredLeases(sweepDeps(world, sent), now())).requeued).toBe(1);
    expect(sent.map((s) => s.job.artifactId)).toEqual([ID]);
    const { handler, runs } = countingWorker();
    await drain(world, handler);
    expect(await read(ID)).toMatchObject({ status: 'ok' });
    expect([...runs.values()]).toEqual([1]);
  });

  it('CR-035 REQ-ENG-009 jobs go out in batches of at most 10, one queue per stage', async () => {
    const { tracking } = world.adapters;
    const create = (fields: Omit<NewArtifact, 'runId'>) =>
      tracking.createArtifact(TENANT, { ...fields, runId: RUN });
    const files = Array.from({ length: 23 }, (_, i) => childId(ID, 'received', i));
    for (const id of files) await create({ id, kind: 'file', direction: 'in', stage: 'received' });
    const enveloped = childId(ID, 'enveloped', 0);
    await create({ id: enveloped, kind: 'file', direction: 'out', stage: 'enveloped' });
    stale();
    const batches: { queue: string; size: number }[] = [];
    const sent: Sent[] = [];
    const deps = queuedDeps(world, sent);
    const counting = {
      ...deps,
      queue: {
        send: async (...args: Parameters<typeof deps.queue.send>) => {
          batches.push({ queue: args[0], size: args[1].length });
          await deps.queue.send(...args);
        },
      },
    };
    expect((await sweepStaleQueued(counting, now())).resent).toBe(24);
    expect(Math.max(...batches.map((b) => b.size))).toBeLessThanOrEqual(10);
    expect(sent.find((s) => s.job.artifactId === enveloped)).toMatchObject({
      queue: 'deliver',
      job: { stage: 'enveloped' },
    });
    expect(new Set(sent.filter((s) => s.job.stage === 'received').map((s) => s.queue))).toEqual(
      new Set(['process']),
    );
  });

  it('CR-035 the sweep pages every store GSI5 shard', () => {
    expect(QUEUED_SHARD_IDS).toEqual(Array.from({ length: QUEUED_SHARDS }, (_, i) => i));
  });
});

describe('crash injection (CR-035 "The sweep dies or fails")', () => {
  /** Runs a sweep in a process that dies right after `step` took effect. */
  async function dyingSweep(step: `tracking.${string}` | `queue.${string}`): Promise<void> {
    const { deps, calls } = crashAfter(world, step);
    const { tracking, queue } = deps.adapters;
    await expect(sweepStaleQueued({ tracking, queue }, now())).rejects.toThrow();
    expect(calls).toContain(step);
  }

  async function processedOnce(): Promise<void> {
    const { handler, runs } = countingWorker();
    await drain(world, handler);
    expect(await read(ID)).toMatchObject({ status: 'ok' });
    expect([...runs.values()]).toEqual([1]);
  }

  it('CR-035 AC8 NFR-09 a sweep that dies before the claim leaves the item for the next queued sweep', async () => {
    await newFile(world, ID);
    stale();
    await dyingSweep('tracking.listStaleQueued');
    expect(await read(ID)).toMatchObject({ status: 'queued', version: 1 });
    expect((await sweepStaleQueued(queuedDeps(world), now())).resent).toBe(1);
    await processedOnce();
  });

  it('CR-035 AC8 NFR-09 a sweep that dies after the claim and before the send leaves the item to the stuck-lease sweep', async () => {
    await newFile(world, ID);
    stale();
    await dyingSweep('tracking.takeLease');
    expect(await read(ID)).toMatchObject({ status: 'processing' });
    expect(await sweepStaleQueued(queuedDeps(world), now())).toEqual(none);
    world.adapters.clock.advanceSeconds(CLAIM_SECONDS + 1);
    expect((await sweepExpiredLeases(sweepDeps(world), now())).requeued).toBe(1);
    await processedOnce();
  });

  it('CR-035 AC8 NFR-09 a sweep that dies after the send and before the move leaves the delayed job to take the lease', async () => {
    await newFile(world, ID);
    stale();
    await dyingSweep('queue.send');
    expect(await read(ID)).toMatchObject({ status: 'processing' });
    await processedOnce();
  });

  it('CR-035 AC8 NFR-09 a sweep that dies after the move leaves the item queued with its job in flight', async () => {
    await newFile(world, ID);
    stale();
    await dyingSweep('tracking.transitionStatus');
    expect(await read(ID)).toMatchObject({ status: 'queued' });
    expect(await sweepStaleQueued(queuedDeps(world), now())).toEqual(none);
    await processedOnce();
  });
});

describe('the age limit (CR-035 Decision 1)', () => {
  it('CR-035 AC13 STALE_QUEUED_SECONDS is 1800 by default, and an override lowers it', async () => {
    expect(STALE_QUEUED_SECONDS).toBe(1800);
    await newFile(world, ID);
    world.adapters.clock.advanceSeconds(61);
    expect(await sweepStaleQueued(queuedDeps(world), now())).toEqual(none);
    expect(
      (await sweepStaleQueued(queuedDeps(world), now(), { staleQueuedSeconds: 60 })).resent,
    ).toBe(1);
  });

  it('CR-035 AC13 an override that is not a positive integer is CONFIG_INVALID', async () => {
    for (const staleQueuedSeconds of [0, -5, 1.5, Number.NaN, '60' as unknown as number]) {
      await expect(
        sweepStaleQueued(queuedDeps(world), now(), { staleQueuedSeconds }),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    }
  });
});
