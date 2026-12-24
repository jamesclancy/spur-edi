// Run completion (CR-031): exact counts, one completion, and a crash after every step.
import { newId } from '@spur/domain';
import type { NewArtifact } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import { checkRun, createQueueHandler, type EngineDeps, LEASE_SECONDS } from '../../src/index.ts';
import {
  crashAfter,
  createWorld,
  jobFor,
  RUN,
  received,
  stage,
  sweepExpiredLeases,
  TENANT,
  type World,
} from '../framework/support.ts';
import { documentsOf } from '../parse/support.ts';
import { SMALL } from '../receive/support.ts';
import { bundle, mappingSource, publish, ruleFor } from '../translate/support.ts';
import { ACTOR, flowWorld, push, pushAndWork, runOf, work } from './support.ts';

const DOCUMENTS = 200;

async function worldWithRun(): Promise<World> {
  const world = await createWorld();
  await world.adapters.tracking.createRun(TENANT, {
    id: RUN,
    trigger: 'event',
    startedAt: world.adapters.clock.now().toISOString(),
  });
  return world;
}

/** Counts the runs that this store really completed, not the repeated calls it refused. */
function countCompletions(world: World): { done: number } {
  const seen = { done: 0 };
  const { tracking, clock } = world.adapters;
  const complete = tracking.completeRun.bind(tracking);
  vi.spyOn(tracking, 'completeRun').mockImplementation(async (...args) => {
    // Another end time each, so the store cannot take a second completion for a repeat.
    clock.advanceSeconds(1);
    const run = await complete(args[0], args[1], {
      ...args[2],
      endedAt: clock.now().toISOString(),
    });
    seen.done += 1;
    return run;
  });
  return seen;
}

describe('completion', () => {
  it('REQ-TRK-003 AC8 200 documents that finish in parallel are counted right and complete the run once', async () => {
    const world = await worldWithRun();
    const { tracking, clock } = world.adapters;
    const ids = Array.from({ length: DOCUMENTS }, () => newId(clock));
    const roots = ids.map(
      (id): NewArtifact => ({
        id,
        kind: 'document',
        direction: 'in',
        stage: 'parsed',
        runId: RUN,
      }),
    );
    await Promise.all(roots.map((r) => tracking.createArtifact(TENANT, r)));
    const completions = countCompletions(world);
    const handler = createQueueHandler('process', [stage(async () => ({}), 'parsed')], world.deps);
    const failed = await Promise.all(
      ids.map((id) => handler([received(jobFor(id, { stage: 'parsed' }))])),
    );
    expect(failed.flat()).toEqual([]);
    expect(await runOf(world, RUN)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: DOCUMENTS, error: 0 },
    });
    expect(completions.done).toBe(1);
  });

  it('CR-031 the hook runs at zero, before the run completes', async () => {
    const world = await worldWithRun();
    const seen: unknown[] = [];
    const deps: EngineDeps = {
      ...world.deps,
      beforeRunCompletes: async ({ tracking }, run) => {
        seen.push(run.status, await tracking.getRunCounts(TENANT, run.id));
      },
    };
    await checkRun(deps, TENANT, RUN);
    expect(seen).toEqual(['running', { pending: 0, ok: 0, error: 0 }]);
    await checkRun(deps, TENANT, RUN);
    expect(seen).toHaveLength(2);
    expect((await runOf(world, RUN)).status).toBe('ok');
  });

  it('CR-031 a zero that only the plain read shows does not complete the run', async () => {
    const world = await worldWithRun();
    const { tracking } = world.adapters;
    const id = newId(world.adapters.clock);
    const root = { id, kind: 'file', direction: 'in', stage: 'received', runId: RUN } as const;
    await tracking.createArtifact(TENANT, root);
    vi.spyOn(tracking, 'getRunCounts').mockResolvedValueOnce({ pending: 0, ok: 1, error: 0 });
    await checkRun(world.deps, TENANT, RUN);
    expect((await tracking.getRun(TENANT, RUN))?.status).toBe('running');
  });

  it('CR-031 a check that fails gives the message back, and the next delivery completes the run', async () => {
    const world = await worldWithRun();
    const { tracking, clock } = world.adapters;
    const id = newId(clock);
    const root = { id, kind: 'file', direction: 'in', stage: 'received', runId: RUN } as const;
    await tracking.createArtifact(TENANT, root);
    vi.spyOn(tracking, 'getRunCounts').mockRejectedValueOnce(new Error('down'));
    const handler = createQueueHandler('process', [stage(async () => ({}))], world.deps);
    // The job names another run: the artifact's own run counts.
    const job = jobFor(id, { runId: newId(clock) });
    expect(await handler([received(job)])).toEqual(['m1']);
    expect((await runOf(world, RUN)).status).toBe('running');
    expect(await handler([received(job, 2)])).toEqual([]);
    expect((await runOf(world, RUN)).status).toBe('ok');
  });

  it('CR-031 Q-295 AC8a a run with several roots is sealed before any of them can finish, and completes when the last one does', async () => {
    const world = await flowWorld({ mapping: mappingSource("throw new Error('broken');") });
    const ids: string[] = [];
    for (const n of [1, 2]) {
      const file = await pushAndWork(world, SMALL.replace('PO-1', `PO-${n}`));
      ids.push(...(await documentsOf(world, file.id)).map((d) => d.id));
    }
    const mapping = { ...(await bundle(mappingSource('return order(po);'))), version: 4 };
    await publish(world, { mappingBundles: [mapping], translationRules: [ruleFor(mapping)] });

    const { tracking } = world.adapters;
    const seal = tracking.sealRun.bind(tracking);
    const before: unknown[] = [];
    world.jobs.length = 0;
    vi.spyOn(tracking, 'sealRun').mockImplementation(async (tenantId, runId) => {
      // No root's job is out yet, so none can finish while the run is open (Q-295).
      await work(world);
      const { status, open, counts } = await runOf(world, runId);
      before.push(status, open, counts, world.jobs.length);
      await seal(tenantId, runId);
    });
    const { run } = await world.runs.retryArtifacts(TENANT, ids, ACTOR);
    expect(before).toEqual(['running', true, { pending: 2, ok: 0, error: 0 }, 0]);
    expect(run.status).toBe('running');
    await work(world);
    expect(await runOf(world, run.id)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 6, error: 0 },
    });
  });
});

describe('crashes', () => {
  /** Sends the artifact's job again, as the queue does when a worker dies. */
  async function redeliver(world: World): Promise<void> {
    world.adapters.clock.advanceSeconds(world.adapters.queue.visibilityTimeoutSeconds + 1);
    await work(world);
    world.adapters.clock.advanceSeconds(LEASE_SECONDS);
    await sweepExpiredLeases(world);
    await work(world);
  }

  const ORDER = mappingSource(`ctx.counters.next('orders');
    return order(po);`);

  it.each([
    ['tracking.commitSideEffects', 1],
    ['blobs.put', 1],
    ['blobs.put', 2],
    ['tracking.writeChildGroups', 1],
    ['queue.send', 1],
    // The process job's flip, then the outbound file's.
    ['tracking.completeStage', 1],
    ['tracking.completeStage', 2],
    ['hook', 1],
    ['tracking.completeRun', 1],
  ] as const)(
    'REQ-TRK-003 REQ-ENG-005 AC8a a crash after %s (%i) ends with the right counts and one completion',
    async (step, nth) => {
      const world = await flowWorld({ mapping: ORDER });
      const { id, runId } = await push(world, SMALL);
      const completions = countCompletions(world);
      const { deps, calls } = crashAfter(world, step === 'hook' ? 'blobs.never' : step, nth);
      const hook = vi.fn(async () => undefined);
      const dying: EngineDeps = {
        ...deps,
        beforeRunCompletes: async () => {
          if (step === 'hook') throw new Error('crash after the hook');
        },
      };
      await work(world, dying);
      if (step !== 'hook') expect(calls.at(-1)).toBe(step);

      const healthy = { ...world, deps: { ...world.deps, beforeRunCompletes: hook } };
      world.adapters.clock.advanceSeconds(world.adapters.queue.visibilityTimeoutSeconds + 1);
      await work(healthy, healthy.deps);
      await redeliver(healthy);

      expect(await runOf(world, runId)).toMatchObject({
        status: 'ok',
        counts: { pending: 0, ok: 4, error: 0 },
      });
      expect(completions.done).toBe(1);
      expect(hook).toHaveBeenCalledTimes(step === 'tracking.completeRun' ? 0 : 1);
      expect(await documentsOf(world, id)).toHaveLength(1);
    },
  );
});
