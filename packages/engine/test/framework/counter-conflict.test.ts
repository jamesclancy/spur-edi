// Q-273, Q-303: a job whose side-effect commit lost a counter CONFLICT is sent again for free.
import { childId, type JobChunk, SpurError } from '@spur/domain';
import type { SideEffects } from '@spur/ports';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ATTEMPT_LIMIT,
  COUNTER_CONFLICT_RESENDS,
  counterConflictDelay,
  createQueueHandler,
  defineStageHandler,
  LEASE_SECONDS,
  type StageDefinition,
} from '../../src/index.ts';
import {
  crashAfter,
  createWorld,
  drain,
  jobFor,
  loseSideEffectCommits,
  newFile,
  onProcess,
  RUN,
  received,
  stage,
  sweepExpiredLeases,
  TENANT,
  type World,
} from './support.ts';

const FILE = '01900000-0000-7000-8000-00000000000f';
const CHUNKS = [0, 1].map((index) => ({
  id: childId(FILE, 'received', index),
  chunk: { index, offset: index * 100, length: 100 } satisfies JobChunk,
}));

let world: World;
beforeEach(async () => {
  world = await createWorld();
});

const status = async (id: string) =>
  (await world.adapters.tracking.getArtifact(TENANT, id))?.status;
const messages = () => world.lines.map((l) => l.message);

/** A body that takes the next number of counter `n`, or reads its own allocation back. */
function counting(extra: Partial<SideEffects> = {}): StageDefinition & { runs: () => number } {
  let runs = 0;
  return {
    ...stage(async ({ artifact, adapters: { tracking }, childId: child }) => {
      runs += 1;
      const made = await tracking.listCounterAllocations(TENANT, artifact.id);
      const value = made[0]?.value ?? ((await tracking.getCounter(TENANT, 'n')) ?? 0n) + 1n;
      const id = child('parsed', 0);
      return {
        children: [
          {
            artifacts: [{ id, kind: 'document', direction: 'in', stage: 'parsed', runId: RUN }],
          },
        ],
        sideEffects: [
          {
            effects: {
              counters: [{ key: 'n', callIndex: 0, value }],
              state: [],
              ...extra,
            },
          },
        ],
      };
    }),
    runs: () => runs,
  };
}

describe('free re-send after a counter conflict', () => {
  it('REQ-ENG-002 REQ-ENG-003 Q-273 Q-303 AC7 each re-send goes to the same queue, stage and chunk with attempt + 1 and a spread delay', async () => {
    for (const { id } of CHUNKS) await newFile(world, id);
    loseSideEffectCommits(world, () => true, 3);
    const send = vi.spyOn(world.adapters.queue, 'send');
    const body = counting();
    const handler = defineStageHandler(body, world.deps);
    const delays: number[][] = [];
    for (const { id, chunk } of CHUNKS) {
      const own: number[] = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        expect(await handler([received(jobFor(id, { chunk, attempt }))])).toEqual([]);
        expect(await status(id)).toBe('queued');
        const [queue, jobs, options] = send.mock.calls.at(-1) ?? [];
        expect(queue).toBe('process');
        expect(jobs).toEqual([
          expect.objectContaining({
            artifactId: id,
            stage: 'received',
            chunk,
            attempt: attempt + 1,
          }),
        ]);
        const delaySeconds = options?.delaySeconds ?? 0;
        expect(delaySeconds).toBe(counterConflictDelay(id, attempt + 1));
        expect(Number.isInteger(delaySeconds) && delaySeconds >= 1 && delaySeconds <= 10).toBe(
          true,
        );
        own.push(delaySeconds);
      }
      expect(await handler([received(jobFor(id, { chunk, attempt: 3 }))])).toEqual([]);
      expect(await status(id)).toBe('ok');
      delays.push(own);
    }
    // The same artifact and attempt give the same delay; the two chunks spread apart.
    expect(CHUNKS.map(({ id }) => counterConflictDelay(id, 1))).toEqual(delays.map((d) => d[0]));
    expect(delays[0]).not.toEqual(delays[1]);
    expect(world.lines.filter((l) => l.message === 'stage.counter_conflict_resent')).toEqual(
      delays.flatMap((own) =>
        own.map((delaySeconds, i) =>
          expect.objectContaining({ level: 'info', attempt: i + 1, delaySeconds }),
        ),
      ),
    );
    expect(world.metrics.filter((m) => 'Errors' in m)).toEqual([]);
    expect(body.runs()).toBe(8);
    const values = await Promise.all(
      CHUNKS.map(async ({ id }) =>
        (await world.adapters.tracking.listCounterAllocations(TENANT, id)).map((a) => a.value),
      ),
    );
    expect(values).toEqual([[1n], [2n]]);
  });

  it('REQ-ENG-007 Q-303 AC8 after 20 free re-sends a counter conflict uses up receives and ends in CONFLICT', async () => {
    const [{ id, chunk }] = CHUNKS as [(typeof CHUNKS)[number]];
    await newFile(world, id);
    loseSideEffectCommits(world, () => true, Number.POSITIVE_INFINITY);
    const handler = defineStageHandler(counting(), world.deps);
    const last = COUNTER_CONFLICT_RESENDS - 1;
    expect(await handler([received(jobFor(id, { chunk, attempt: last }))])).toEqual([]);
    expect(messages()).toEqual(['stage.counter_conflict_resent']);
    world.lines.length = 0;

    const job = jobFor(id, { chunk, attempt: COUNTER_CONFLICT_RESENDS });
    for (let receiveCount = 1; receiveCount < ATTEMPT_LIMIT; receiveCount++) {
      expect(await handler([received(job, receiveCount)])).toEqual(['m1']);
      expect(await status(id)).toBe('queued');
    }
    expect(await handler([received(job, ATTEMPT_LIMIT)])).toEqual([]);
    expect(await world.adapters.tracking.getArtifact(TENANT, id)).toMatchObject({
      status: 'error',
      error: { code: 'CONFLICT' },
    });
    expect(messages()).toEqual([...Array(ATTEMPT_LIMIT - 1).fill('stage.retry'), 'stage.failed']);
    expect(world.metrics.filter((m) => 'Errors' in m)).toMatchObject([
      { Errors: 1, Code: 'CONFLICT' },
    ]);
  });

  it('REQ-ENG-007 Q-303 AC9 a conflict of state writes only uses up an attempt', async () => {
    const id = await newFile(world);
    loseSideEffectCommits(world, () => true, 1);
    const handler = defineStageHandler(
      stage(async () => ({
        sideEffects: [
          {
            effects: {
              counters: [],
              state: [{ op: 'set', namespace: 'ns', key: 'k', value: 1, expectVersion: null }],
            },
          },
        ],
      })),
      world.deps,
    );
    const send = vi.spyOn(world.adapters.queue, 'send');
    expect(await handler([received(jobFor(id))])).toEqual(['m1']);
    expect(messages()).toEqual(['stage.retry']);
    expect(send).not.toHaveBeenCalled();
  });

  it('REQ-ENG-007 Q-303 AC9 a conflict of a later commit step uses up an attempt', async () => {
    const id = await newFile(world);
    vi.spyOn(world.adapters.tracking, 'writeChildGroups').mockRejectedValueOnce(
      new SpurError('CONFLICT', 'A child moved'),
    );
    const send = vi.spyOn(world.adapters.queue, 'send');
    const handler = defineStageHandler(counting(), world.deps);
    expect(await handler([received(jobFor(id))])).toEqual(['m1']);
    expect(messages()).toEqual(['stage.retry']);
    expect(send).not.toHaveBeenCalled();
    // The redelivery reads its allocation back and ends ok.
    expect(await handler([received(jobFor(id), 2)])).toEqual([]);
    expect(await status(id)).toBe('ok');
  });

  it('REQ-ENG-003 NFR-09 Q-273 AC10 a crash between the re-send and the flip leaves one job that wins the lease', async () => {
    const [{ id, chunk }] = CHUNKS as [(typeof CHUNKS)[number]];
    await newFile(world, id);
    loseSideEffectCommits(world, () => true, 1);
    const body = counting();
    const { queue, clock, tracking } = world.adapters;
    await queue.send('process', [jobFor(id, { chunk })]);
    const { deps, calls } = crashAfter(world, 'queue.send');
    await queue.pump(onProcess(createQueueHandler('process', [body], deps)));
    expect(calls).toContain('queue.send');
    expect(await status(id)).toBe('processing');

    // The re-sent job and the redelivered original find the lease held and are dropped.
    const healthy = createQueueHandler('process', [body], world.deps);
    await drain(world, healthy, 2);
    expect(body.runs()).toBe(1);
    expect(messages().filter((m) => m === 'job.duplicate').length).toBeGreaterThanOrEqual(2);

    clock.advanceSeconds(LEASE_SECONDS);
    expect(await sweepExpiredLeases(world)).toEqual([id]);
    await drain(world, healthy);
    expect(body.runs()).toBe(2);
    expect(await status(id)).toBe('ok');
    const allocations = await tracking.listCounterAllocations(TENANT, id);
    expect(allocations.map((a) => a.value)).toEqual([1n]);
    expect(queue.deadLetters('process')).toEqual([]);
  });
});
