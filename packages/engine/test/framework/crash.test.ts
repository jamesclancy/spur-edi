// AC4 and AC4a: a crash after any commit step is repaired by running the job again.
import { childId, SpurError } from '@spur/domain';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createQueueHandler,
  defineStageHandler,
  type EngineDeps,
  LEASE_SECONDS,
  type StageDefinition,
} from '../../src/index.ts';
import {
  COMMIT_STEPS,
  type CommitStep,
  childStage,
  chunkKey,
  crashAfter,
  createWorld,
  drain,
  events,
  fanOut,
  finalState,
  jobFor,
  newFile,
  onProcess,
  RUN,
  readObject,
  received,
  stage,
  sweepExpiredLeases,
  TENANT,
  type World,
} from './support.ts';

const PARENT = '01900000-0000-7000-8000-00000000000a';
const CHILDREN = 12;

let world: World;
beforeEach(async () => {
  world = await createWorld();
});

const worker = (deps: EngineDeps, ...stages: StageDefinition[]) =>
  createQueueHandler('process', stages, deps);

async function uninterrupted() {
  const clean = await createWorld();
  await newFile(clean, PARENT);
  await clean.adapters.queue.send('process', [jobFor(PARENT)]);
  await drain(clean, worker(clean.deps, fanOut(CHILDREN), childStage()));
  return finalState(clean, PARENT, CHILDREN);
}

/** Runs the parent's job in a process that dies after `step`; the queue sees a failed batch. */
async function crash(step: CommitStep, parent: StageDefinition): Promise<string[]> {
  await newFile(world, PARENT);
  await world.adapters.queue.send('process', [jobFor(PARENT)]);
  const { deps, calls } = crashAfter(world, step);
  await world.adapters.queue.pump(onProcess(worker(deps, parent)));
  return calls;
}

describe('crash after each commit step', () => {
  it.each(COMMIT_STEPS)(
    'REQ-ENG-005 NFR-09 AC4 a crash after %s and a re-run end like an uninterrupted run',
    async (step) => {
      const parent = fanOut(CHILDREN);
      const children = childStage();
      const calls = await crash(step, parent);
      expect(calls.at(-1)).toBe(step);

      const healthy = worker(world.deps, parent, children);
      await drain(world, healthy, 1);
      world.adapters.clock.advanceSeconds(LEASE_SECONDS);
      const flipped = step === 'tracking.completeStage';
      expect(await sweepExpiredLeases(world)).toEqual(flipped ? [] : [PARENT]);
      await drain(world, healthy);

      const expected = await uninterrupted();
      // Side effects come first, so only a crash there leaves no object for the re-run to keep.
      const kept = step === 'tracking.commitSideEffects' ? 2 : 1;
      expected.objects[chunkKey(PARENT)] = `written by run ${kept}`;
      expect(await finalState(world, PARENT, CHILDREN)).toEqual(expected);
      expect(parent.runs()).toBe(flipped ? 1 : 2);
      expect([...children.runs.values()]).toEqual(Array(CHILDREN).fill(1));
    },
  );

  it('REQ-ENG-005 Q-261 AC4 side effects are committed before objects, children, jobs and the flip', async () => {
    const calls = await crash('tracking.completeStage', fanOut(1));
    const steps: readonly string[] = COMMIT_STEPS;
    expect(calls.filter((c) => steps.includes(c))).toEqual(COMMIT_STEPS);
  });

  it('REQ-ENG-005 Q-257 AC4 the first stored object is kept on a re-run', async () => {
    const parent = fanOut(1);
    await crash('blobs.put', parent);
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    await worker(world.deps, parent)([received(jobFor(PARENT))]);
    expect(parent.runs()).toBe(2);
    expect(await readObject(world, chunkKey(PARENT))).toBe('written by run 1');
  });

  it('REQ-ENG-005 AC4 a CONFLICT on a key the job does not own is not swallowed', async () => {
    const other = await newFile(world);
    const meta = { artifactId: other, contentType: 'text/plain' };
    const key = chunkKey(other);
    await world.adapters.blobs.put(key, Buffer.from('theirs'), { ...meta, tenantId: TENANT });
    const id = await newFile(world);
    const run = async () => ({ payloads: [{ key, body: Buffer.from('ours'), meta }] });
    const handler = defineStageHandler(stage(run), world.deps);
    expect(await handler([received(jobFor(id))])).toEqual(['m1']);
    expect((await world.adapters.tracking.getArtifact(TENANT, id))?.status).toBe('queued');
  });
});

describe('counter contention without a crash', () => {
  it('REQ-ENG-005 REQ-SCR-007 Q-261 AC6a a retry after a moved counter stores the number it was allocated', async () => {
    const { tracking } = world.adapters;
    const [a, b] = [await newFile(world), await newFile(world)];
    let runsOfA = 0;
    const invoice: StageDefinition = stage(async ({ artifact, childId: child }) => {
      const made = await tracking.listCounterAllocations(TENANT, artifact.id);
      const value = made[0]?.value ?? ((await tracking.getCounter(TENANT, 'invoice')) ?? 0n) + 1n;
      // B runs to its end between A's read of the counter and A's commit.
      if (artifact.id === a && ++runsOfA === 1) {
        expect(await handler([received(jobFor(b), 1, 'b')])).toEqual([]);
      }
      const key = chunkKey(artifact.id);
      const meta = { artifactId: artifact.id, contentType: 'text/plain' };
      return {
        payloads: [{ key, body: Buffer.from(`invoice ${value}`), meta }],
        children: [
          {
            artifacts: [
              {
                id: child('translated', 0),
                kind: 'document',
                direction: 'out',
                stage: 'translated',
                runId: RUN,
                businessRef: `invoice ${value}`,
              },
            ],
          },
        ],
        sideEffects: [
          { effects: { counters: [{ key: 'invoice', callIndex: 0, value }], state: [] } },
        ],
      };
    });
    const handler = defineStageHandler(invoice, world.deps);

    expect(await handler([received(jobFor(a), 1, 'a')])).toEqual(['a']);
    expect(await handler([received(jobFor(a), 2, 'a')])).toEqual([]);

    const result = async (id: string) => ({
      status: (await tracking.getArtifact(TENANT, id))?.status,
      stored: await readObject(world, chunkKey(id)),
      child: (await tracking.getArtifact(TENANT, childId(id, 'translated', 0)))?.businessRef,
      allocated: (await tracking.listCounterAllocations(TENANT, id)).map((c) => c.value),
    });
    const invoiced = (n: bigint) => ({
      status: 'ok',
      stored: `invoice ${n}`,
      child: `invoice ${n}`,
      allocated: [n],
    });
    expect(await result(b)).toEqual(invoiced(1n));
    expect(await result(a)).toEqual(invoiced(2n));
    const outcomes = world.lines.map((l) => l.message).filter((m) => m.startsWith('stage.'));
    expect(outcomes).toEqual(['stage.done', 'stage.retry', 'stage.done']);
  });
});

describe('crash between the send and the flip', () => {
  it('REQ-ENG-003 REQ-ENG-004 REQ-ENG-005 Q-257 AC4a every child is processed exactly once', async () => {
    const { tracking, clock, queue } = world.adapters;
    const parent = fanOut(CHILDREN);
    const children = childStage();
    // Dies after the first of two batch sends: ten jobs are out, two are not.
    await crash('queue.send', parent);
    const leased = await tracking.getArtifact(TENANT, PARENT);
    expect(leased).toMatchObject({ status: 'processing' });
    expect(Date.parse(leased?.leaseUntil ?? '')).toBeGreaterThan(clock.now().getTime());

    // The children already sent run while the parent is still `processing`.
    const healthy = worker(world.deps, parent, children);
    await drain(world, healthy, 2);
    expect(children.runs.size).toBe(10);
    expect(await sweepExpiredLeases(world)).toEqual([]);

    clock.advanceSeconds(LEASE_SECONDS);
    expect(await sweepExpiredLeases(world)).toEqual([PARENT]);
    world.lines.length = 0;
    await drain(world, healthy);

    expect((await tracking.getArtifact(TENANT, PARENT))?.status).toBe('ok');
    expect(await finalState(world, PARENT, CHILDREN)).toEqual(await uninterrupted());
    expect([...children.runs.values()]).toEqual(Array(CHILDREN).fill(1));
    expect(world.lines.filter((l) => l.message === 'job.duplicate')).toHaveLength(10);
    expect(await events(world, PARENT)).toHaveLength(1);
    expect(queue.deadLetters('process')).toEqual([]);
  });
});

it('REQ-ENG-004 REQ-CON-007 AC5 child ids are the UUIDv5 of parent, stage and index', async () => {
  const seen: string[][] = [];
  await newFile(world, PARENT);
  const handler = defineStageHandler(
    stage(async (ctx) => {
      seen.push([0, 1].map((i) => ctx.childId('parsed', i)));
      if (seen.length === 1) throw new SpurError('INTERNAL', 'Try again');
      return {};
    }),
    world.deps,
  );
  await handler([received(jobFor(PARENT))]);
  await handler([received(jobFor(PARENT), 2)]);
  const expected = [childId(PARENT, 'parsed', 0), childId(PARENT, 'parsed', 1)];
  expect(seen).toEqual([expected, expected]);
  expect(expected[0]?.[14]).toBe('5');
});
