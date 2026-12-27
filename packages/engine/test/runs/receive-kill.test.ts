// WP-608e (Q-862): a receive killed between creating its inbound file and recording it as seen
// leaves a `queued` file that never went through the duplicate check (REQ-CH-003). Whatever sends
// that file's process job, the queued safety net (CR-035) or `resendQueued` (Q-269), the file's
// documents go out once (NFR-09).
import { createHash } from 'node:crypto';
import type { Artifact, CompiledChannel, NewInboundSeen } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import {
  LEASE_SECONDS,
  REQUEUE_DELAY_SECONDS,
  STALE_QUEUED_SECONDS,
  sweepExpiredLeases,
  sweepStaleQueued,
} from '../../src/index.ts';
import { crashAfter, TENANT, type World } from '../framework/support.ts';
import { artifact, CHANNEL, documentsOf, interchange, ordersMessage } from '../parse/support.ts';
import { SMALL, THREE_CHUNKS } from '../receive/support.ts';
import { publish } from '../translate/support.ts';
import {
  ACTOR,
  type FlowWorld,
  filesIn,
  flowWorld,
  push,
  pushAndWork,
  runOf,
  work,
} from './support.ts';

const DAY = 86_400;

/** Waits out the age limit, runs the queued sweep, then runs every job it sent. */
async function netCatchesUp(world: World): Promise<number> {
  const { tracking, queue, clock } = world.adapters;
  clock.advanceSeconds(STALE_QUEUED_SECONDS + 1);
  const { resent } = await sweepStaleQueued({ tracking, queue, log: world.deps.log }, clock.now());
  clock.advanceSeconds(REQUEUE_DELAY_SECONDS);
  await work(world);
  return resent;
}

/**
 * Receives `body` with the inbound-seen record failing, as a receive killed before it returns does.
 * Returns the file the receive created: `queued`, with no seen record and no job.
 */
async function killedReceive(world: FlowWorld, body = SMALL): Promise<Artifact> {
  const { tracking } = world.adapters;
  let killed: string | undefined;
  const record = vi.spyOn(tracking, 'recordInboundSeen');
  record.mockImplementationOnce(async (_tenantId, entry: NewInboundSeen) => {
    killed = entry.artifactId;
    throw new Error('killed');
  });
  await expect(push(world, body)).rejects.toThrow('killed');
  record.mockRestore();
  if (killed === undefined) throw new Error('the receive did not reach its inbound-seen record');
  const file = await artifact(world, killed);
  expect(file).toMatchObject({ stage: 'received', status: 'queued' });
  return file;
}

async function withDuplicatePolicy(world: FlowWorld, duplicatePolicy: string): Promise<void> {
  const { channels } = await world.adapters.configSnapshots.current(TENANT);
  await publish(world, {
    channels: channels.map((c: CompiledChannel) =>
      c.id === CHANNEL ? { ...c, settings: { ...c.settings, duplicatePolicy } } : c,
    ),
  });
}

const sentFiles = async (world: FlowWorld): Promise<number> =>
  Object.keys(await filesIn(world.folders.out)).length;

const duplicateOf = (first: Pick<Artifact, 'id'>) => ({
  stage: 'received',
  status: 'error',
  error: { code: 'DUPLICATE_FILE', details: { firstArtifactId: first.id } },
});

describe('a receive killed before its inbound-seen record (Q-862)', () => {
  it('Q-862 NFR-09 REQ-CH-003 WP-608e AC1 a re-receipt killed after an ok file is refused as DUPLICATE_FILE by the net, and the documents go out once', async () => {
    const world = await flowWorld();
    const first = await pushAndWork(world, SMALL);
    expect(first.status).toBe('ok');
    expect(await sentFiles(world)).toBe(1);

    const again = await killedReceive(world);
    await work(world);
    expect(await netCatchesUp(world)).toBe(1);

    expect(await artifact(world, again.id)).toMatchObject(duplicateOf(first));
    expect(await documentsOf(world, again.id)).toEqual([]);
    expect(await sentFiles(world)).toBe(1);
    expect(await runOf(world, again.runId)).toMatchObject({
      status: 'error',
      counts: { pending: 0, error: 1 },
    });

    // A third receipt is refused by its own process job (Q-896).
    const third = await pushAndWork(world, SMALL);
    expect(third).toMatchObject(duplicateOf(first));
    expect(await sentFiles(world)).toBe(1);
  });

  it('Q-862 REQ-CH-003 WP-608e AC1 under duplicatePolicy skip the killed re-receipt ends discarded', async () => {
    const world = await flowWorld();
    await withDuplicatePolicy(world, 'skip');
    const first = await pushAndWork(world, SMALL);
    const again = await killedReceive(world);
    expect(await netCatchesUp(world)).toBe(1);
    const refused = await artifact(world, again.id);
    expect(refused).toMatchObject({ stage: 'received', status: 'discarded' });
    const { items } = await world.adapters.tracking.listEvents(TENANT, again.id);
    expect(items).toContainEqual(
      expect.objectContaining({ code: 'DUPLICATE_FILE', data: { firstArtifactId: first.id } }),
    );
    expect(await sentFiles(world)).toBe(1);
  });

  it('Q-862 REQ-CH-003 WP-608e AC1 under duplicatePolicy allow the killed re-receipt is processed, as a received duplicate is', async () => {
    const world = await flowWorld();
    await withDuplicatePolicy(world, 'allow');
    await pushAndWork(world, SMALL);
    const again = await killedReceive(world);
    expect(await netCatchesUp(world)).toBe(1);
    expect(await artifact(world, again.id)).toMatchObject({ status: 'ok' });
    expect(await sentFiles(world)).toBe(2);
  });

  it('Q-862 NFR-09 WP-608e AC1 a killed re-receipt of a file of three chunks is refused before its fan-out', async () => {
    const world = await flowWorld();
    // An earlier receipt of the file, as its seen record names it; processing it would be slow.
    const firstArtifactId = '01900000-0000-7000-8000-0000000000f1';
    await world.adapters.tracking.recordInboundSeen(TENANT, {
      channelId: CHANNEL,
      sha256: createHash('sha256').update(THREE_CHUNKS).digest('hex'),
      filename: 'orders.edi',
      seenAt: world.adapters.clock.now().toISOString(),
      artifactId: firstArtifactId,
      ttlSeconds: 86_400,
    });
    const again = await killedReceive(world, THREE_CHUNKS);
    expect(await netCatchesUp(world)).toBe(1);
    expect(await artifact(world, again.id)).toMatchObject(duplicateOf({ id: firstArtifactId }));
    expect(await documentsOf(world, again.id)).toEqual([]);
    expect(await sentFiles(world)).toBe(0);
  });

  it('Q-862 NFR-09 WP-608e AC2 a killed first receipt that the net processes first makes the next receipt a duplicate', async () => {
    const world = await flowWorld();
    const first = await killedReceive(world);
    expect(await netCatchesUp(world)).toBe(1);
    expect(await artifact(world, first.id)).toMatchObject({ status: 'ok' });
    expect(await sentFiles(world)).toBe(1);

    const again = await pushAndWork(world, SMALL);
    expect(again).toMatchObject(duplicateOf(first));
    expect(await sentFiles(world)).toBe(1);
  });

  it('Q-862 NFR-09 WP-608e AC2 a killed first receipt received again before the net runs is processed once, as the later file', async () => {
    const world = await flowWorld();
    const first = await killedReceive(world);
    const again = await pushAndWork(world, SMALL);
    expect(again.status).toBe('ok');
    expect(await sentFiles(world)).toBe(1);

    expect(await netCatchesUp(world)).toBe(1);
    expect(await artifact(world, first.id)).toMatchObject(duplicateOf(again));
    expect(await documentsOf(world, first.id)).toEqual([]);
    expect(await sentFiles(world)).toBe(1);
  });

  it('Q-862 Q-269 NFR-09 WP-608e AC3 a first file whose job resendQueued sends again is processed once, its duplicate refused', async () => {
    const world = await flowWorld();
    const { queue } = world.adapters;
    const send = vi.mocked(queue.send);
    const impl = send.getMockImplementation();
    if (impl === undefined) throw new Error('the flow world records its sends');
    // The sink dies between the inbound-seen record and the job: the job is lost.
    send.mockImplementationOnce(async () => undefined);
    const first = await push(world, SMALL);
    await work(world);
    expect(await artifact(world, first.id)).toMatchObject({ status: 'queued' });

    const again = await pushAndWork(world, SMALL);
    expect(again).toMatchObject(duplicateOf(first));
    expect(await artifact(world, first.id)).toMatchObject({ status: 'ok' });
    expect(await sentFiles(world)).toBe(1);
  });

  it('Q-862 WP-608e a different file of the same name is no duplicate after a killed receipt', async () => {
    const world = await flowWorld();
    const first = await killedReceive(world);
    const other = await pushAndWork(world, interchange([ordersMessage('2')]));
    expect(other.status).toBe('ok');
    expect(await netCatchesUp(world)).toBe(1);
    expect(await artifact(world, first.id)).toMatchObject({ status: 'ok' });
    expect(await sentFiles(world)).toBe(2);
  });
});

/** Publishes no routes; the function it returns publishes them again. */
async function withoutRoutes(world: FlowWorld): Promise<() => Promise<void>> {
  const { routes } = await world.adapters.configSnapshots.current(TENANT);
  await publish(world, { routes: [] });
  return () => publish(world, { routes });
}

/** The newest received file below `id`: the root a reprocess of it created. */
async function reprocessed(world: FlowWorld, id: string): Promise<Artifact> {
  const files = (await documentsOf(world, id)).filter((a) => a.kind === 'file');
  expect(files).toHaveLength(1);
  return files[0] as Artifact;
}

describe('operator retries and reprocesses of a received file (Q-862)', () => {
  /** A first file `ok`, then a killed re-receipt that the net fails with CONFIG_INVALID. */
  async function failedBeforeCheck(world: FlowWorld) {
    const first = await pushAndWork(world, SMALL);
    const restore = await withoutRoutes(world);
    const again = await killedReceive(world);
    expect(await netCatchesUp(world)).toBe(1);
    expect(await artifact(world, again.id)).toMatchObject({
      status: 'error',
      error: { code: 'CONFIG_INVALID' },
    });
    await restore();
    return { first, again };
  }

  it('Q-862 NFR-09 WP-608e AC6 a retry of a killed re-receipt that failed before the check is refused as DUPLICATE_FILE', async () => {
    const world = await flowWorld();
    const { first, again } = await failedBeforeCheck(world);
    await world.runs.retryArtifacts(TENANT, [again.id], ACTOR);
    await work(world);
    expect(await artifact(world, again.id)).toMatchObject(duplicateOf(first));
    expect(await documentsOf(world, again.id)).toEqual([]);
    expect(await sentFiles(world)).toBe(1);
  });

  it('Q-862 NFR-09 WP-608e AC6 a reprocess of a killed re-receipt that failed before the check is refused as DUPLICATE_FILE', async () => {
    const world = await flowWorld();
    const { first, again } = await failedBeforeCheck(world);
    await world.runs.reprocessFiles(TENANT, [again.id], ACTOR);
    await work(world);
    const child = await reprocessed(world, again.id);
    expect(child).toMatchObject(duplicateOf(first));
    expect(await documentsOf(world, child.id)).toEqual([]);
    expect(await sentFiles(world)).toBe(1);
  });

  /** A checked first file, its window of one day over, and the same file received again since. */
  async function expiredRecord(world: FlowWorld, failFirst: boolean) {
    await withDuplicatePolicy(world, 'error');
    const { channels } = await world.adapters.configSnapshots.current(TENANT);
    await publish(world, {
      channels: channels.map((c: CompiledChannel) =>
        c.id === CHANNEL ? { ...c, settings: { ...c.settings, duplicateWindowDays: 1 } } : c,
      ),
    });
    const restore = failFirst ? await withoutRoutes(world) : undefined;
    const first = await pushAndWork(world, SMALL);
    await restore?.();
    world.adapters.clock.advanceSeconds(2 * DAY);
    const later = await pushAndWork(world, SMALL);
    expect(later.status).toBe('ok');
    return { first, later };
  }

  it('Q-862 REQ-CH-003 WP-608e AC7 a retry of a checked file whose expired record now names a later file is processed', async () => {
    const world = await flowWorld();
    const { first } = await expiredRecord(world, true);
    expect(first).toMatchObject({ status: 'error', error: { code: 'CONFIG_INVALID' } });
    expect(await sentFiles(world)).toBe(1);
    await world.runs.retryArtifacts(TENANT, [first.id], ACTOR);
    await work(world);
    expect(await artifact(world, first.id)).toMatchObject({ status: 'ok' });
    expect(await sentFiles(world)).toBe(2);
  });

  it('Q-862 REQ-CH-003 WP-608e AC7 a reprocess of a checked file whose expired record now names a later file is processed', async () => {
    const world = await flowWorld();
    const { first } = await expiredRecord(world, false);
    expect(await sentFiles(world)).toBe(2);
    await world.runs.reprocessFiles(TENANT, [first.id], ACTOR);
    await work(world);
    expect(await reprocessed(world, first.id)).toMatchObject({ status: 'ok' });
    expect(await sentFiles(world)).toBe(3);
  });

  it('Q-862 Q-293 WP-608e AC7 a reprocess of a file its record names is processed', async () => {
    const world = await flowWorld();
    const first = await pushAndWork(world, SMALL);
    await world.runs.reprocessFiles(TENANT, [first.id], ACTOR);
    await work(world);
    expect(await reprocessed(world, first.id)).toMatchObject({ status: 'ok' });
    expect(await sentFiles(world)).toBe(2);
  });
});

/** Tracking calls a receive of a duplicate may die at, and whether it dies before or after one. */
const DUPLICATE_KILLS = [
  ['createArtifact', 'after'],
  ['recordInboundSeen', 'after'],
  ['transitionStatus', 'after'],
  ['takeLease', 'after'],
  ['completeStage', 'after'],
  ['getRunCounts', 'before'],
] as const;

describe('a receive of a duplicate killed part way (Q-896)', () => {
  /**
   * Pushes `SMALL` again under a new event run, with the process dying at `method`: the call (and
   * everything after it in this receive) never returns. Nothing receives into that run again, as
   * for a folder watch or an http-in request, whose next attempt starts a run of its own.
   */
  async function killedDuplicate(
    world: FlowWorld,
    method: (typeof DUPLICATE_KILLS)[number][0],
    when: 'before' | 'after',
  ): Promise<Artifact> {
    const { tracking } = world.adapters;
    const create = tracking.createArtifact;
    let created: Artifact | undefined;
    tracking.createArtifact = async (...args) => {
      created = await create.apply(tracking, args);
      return created;
    };
    const original = tracking[method].bind(tracking) as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(tracking, method);
    (
      spy as unknown as { mockImplementation(f: (...args: unknown[]) => unknown): void }
    ).mockImplementation(async (...args: unknown[]) => {
      if (when === 'after') await original(...args);
      throw new Error('killed');
    });
    await push(world, SMALL).catch((error: unknown) => {
      if (!(error instanceof Error) || error.message !== 'killed') throw error;
    });
    spy.mockRestore();
    tracking.createArtifact = create;
    if (created === undefined) throw new Error('the receive created no file');
    return created;
  }

  it.each(
    DUPLICATE_KILLS.flatMap(([method, when]) =>
      (['error', 'skip'] as const).map((policy) => [policy, when, method] as const),
    ),
  )(
    'Q-896 CR-031 NFR-09 REQ-CH-003 WP-608e under policy %s a duplicate whose receive dies %s %s still ends its run, and the documents go out once',
    async (policy, when, method) => {
      const world = await flowWorld();
      await withDuplicatePolicy(world, policy);
      const first = await pushAndWork(world, SMALL);
      const again = await killedDuplicate(world, method, when);

      // The jobs in flight, then the stuck-lease sweep and the queued safety net.
      await work(world);
      const { tracking, queue, clock } = world.adapters;
      clock.advanceSeconds(LEASE_SECONDS + 1);
      await sweepExpiredLeases({ tracking, queue, log: world.deps.log }, clock.now());
      await netCatchesUp(world);

      const run = await runOf(world, again.runId);
      expect(run.status, `${method} ${when}`).not.toBe('running');
      expect(run.counts).toMatchObject({ pending: 0 });
      const root = await artifact(world, again.id);
      expect(root).toMatchObject(
        policy === 'error' ? duplicateOf(first) : { stage: 'received', status: 'discarded' },
      );
      expect(await documentsOf(world, root.id)).toEqual([]);
      expect(await sentFiles(world)).toBe(1);
    },
  );

  /** Tracking calls of the duplicate's process job, its refusal and its run check. */
  const JOB_KILLS = [
    'tracking.takeLease',
    'tracking.getInboundSeen',
    'tracking.completeStage',
    'tracking.appendEvents',
    'tracking.getRunCounts',
    'tracking.completeRun',
  ] as const;

  it.each(
    JOB_KILLS.flatMap((step) =>
      (['error', 'skip'] as const).map((policy) => [policy, step] as const),
    ),
  )(
    'Q-896 CR-031 NFR-09 REQ-CH-003 WP-608e under policy %s a duplicate whose process job dies after %s still ends its run, and the documents go out once',
    async (policy, step) => {
      const world = await flowWorld();
      await withDuplicatePolicy(world, policy);
      const first = await pushAndWork(world, SMALL);
      const again = await push(world, SMALL);
      expect(again).toMatchObject({ status: 'queued' });

      // The process dies at `step` of the duplicate's job; its message comes back.
      const { deps, calls } = crashAfter(world, step);
      await work(world, deps).catch(() => undefined);
      expect(calls, step).toContain(step);
      await work(world);
      const { tracking, queue, clock } = world.adapters;
      clock.advanceSeconds(LEASE_SECONDS + 1);
      await sweepExpiredLeases({ tracking, queue, log: world.deps.log }, clock.now());
      await netCatchesUp(world);

      const run = await runOf(world, again.runId);
      expect(run.status, step).not.toBe('running');
      expect(run.counts).toMatchObject({ pending: 0 });
      expect(await artifact(world, again.id)).toMatchObject(
        policy === 'error' ? duplicateOf(first) : { stage: 'received', status: 'discarded' },
      );
      expect(await documentsOf(world, again.id)).toEqual([]);
      expect(await sentFiles(world)).toBe(1);
    },
  );
});
