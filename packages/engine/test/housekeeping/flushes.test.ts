// WP-306c: the lost-flush sweep. A merge batch whose flush job was lost is flushed anyway, never
// early, and exactly once (CR-035 Decision 3, CR-036, section 8 stage 4, REQ-ENG-003).
import { type DocumentJob, newId } from '@spur/domain';
import type { Artifact, RunCounterShard } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import {
  CLAIM_SECONDS,
  createQueueHandler,
  type FlushSweepDeps,
  flushStage,
  LEASE_SECONDS,
  MERGE_BATCH_EVENT_CODE,
  MERGED_EVENT_CODE,
  REQUEUE_DELAY_SECONDS,
  runHousekeeping,
  STALE_QUEUED_SECONDS,
  sweepExpiredLeases,
  sweepLostFlushes,
} from '../../src/index.ts';
import { checkRun } from '../../src/runs/complete.ts';
import { ordersFile, x12Order } from '../envelope/support.ts';
import { crashAfter, events, received, TENANT, type World } from '../framework/support.ts';
import {
  batchFileOf,
  batchOf,
  deliveredFiles,
  engine,
  losingFlushes,
  mergeWorld,
  outboundDocuments,
  processAll,
  receiveRun,
  segments,
  waitFor,
} from '../merge/support.ts';
import { BUYER, CHANNEL } from '../parse/support.ts';
import { flushDeps, housekeepingDeps, type Sent, sweepDeps } from './support.ts';

const numbered = () => {
  let n = 0;
  return () => [x12Order(`PO-${String(++n).padStart(3, '0')}`)];
};
const orders = (text: string) => segments(text).flatMap((s) => (s[0] === 'ZHD' ? [s[1]] : []));
const three = [ordersFile(false, '1'), ordersFile(false, '2'), ordersFile(false, '3')];
const none = { resent: 0, skipped: 0, notDue: 0, unknown: 0 };
const now = (world: World): Date => world.adapters.clock.now();

async function batchFileFor(world: World, inboundId: string): Promise<Artifact> {
  const [document] = await outboundDocuments(world, inboundId);
  return batchFileOf(world, document?.id ?? '');
}

async function read(world: World, id: string): Promise<Artifact> {
  const artifact = await world.adapters.tracking.getArtifact(TENANT, id);
  if (artifact === null) throw new Error(`missing ${id}`);
  return artifact;
}

/** Moves the clock to `at` (epoch ms). */
function moveTo(world: World, at: number): void {
  const left = at - now(world).getTime();
  expect(left).toBeGreaterThanOrEqual(0);
  world.adapters.clock.advanceSeconds(left / 1000);
}

/** A run that its starter keeps open, with one received file per entry of `files`. */
async function openRun(world: World, files: string[]) {
  const { tracking, blobs, clock } = world.adapters;
  const runId = newId(clock);
  await tracking.createRun(TENANT, {
    id: runId,
    trigger: 'event',
    startedAt: clock.now().toISOString(),
    open: true,
  });
  const ids: string[] = [];
  for (const text of files) {
    const id = newId(clock);
    const key = `t/${TENANT}/in/2026/12/24/${id}`;
    const bytes = Buffer.from(text);
    await blobs.put(key, bytes, { tenantId: TENANT, artifactId: id, contentType: 'text/plain' });
    await tracking.createArtifact(TENANT, {
      id,
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId,
      channelId: CHANNEL,
      blob: { key, offset: 0, length: bytes.length },
    });
    ids.push(id);
  }
  return { runId, ids };
}

/**
 * A 60 s window batch of three documents whose delayed flush job was lost. Returns the waiting
 * file, its `flushAt`, the lost job and the engine's handlers.
 */
async function lostWindow(windowSeconds = 60) {
  const world = await mergeWorld({ kind: 'window', windowSeconds }, numbered());
  // Every envelope step that saw no MERGE_BATCH event yet sends the window's job: all are lost.
  const losing = losingFlushes(world);
  const { handlers, delivered, flushes } = engine(losing.deps);
  const { ids } = await receiveRun(world, three);
  expect(await processAll(world, ids, losing.deps)).toEqual([]);
  expect(losing.lost.length).toBeGreaterThan(0);
  const file = await batchFileFor(world, ids[0] ?? '');
  const { batch } = await batchOf(world, file);
  const flushAt = Date.parse(batch?.flushAt ?? '');
  return {
    world,
    file,
    flushAt,
    lost: losing.lost[0] as DocumentJob,
    handlers,
    delivered,
    flushes,
  };
}

/** The one merged file, its three orders once each, and the batch flushed. */
async function flushedOnce(
  world: World,
  file: Artifact,
  delivered: readonly DocumentJob[],
  expected = ['PO-001', 'PO-002', 'PO-003'],
): Promise<string> {
  const files = await deliveredFiles(world, delivered);
  expect(files).toHaveLength(1);
  const text = files[0]?.text ?? '';
  expect(segments(text).filter((s) => s[0] === 'ISA')).toHaveLength(1);
  expect(orders(text).sort()).toEqual(expected);
  expect((await batchOf(world, file)).batch).toMatchObject({
    status: 'flushed',
    memberCount: expected.length,
  });
  expect(await read(world, file.id)).toMatchObject({ status: 'ok', stage: 'enveloped' });
  const merged = (await events(world, file.id)).filter((e) => e.code === MERGED_EVENT_CODE);
  expect(merged).toHaveLength(1);
  return text;
}

describe('candidates (CR-036)', () => {
  it('CR-036 Q-294 AC0a the sweep lists its candidates with listStaleMergeFiles only', async () => {
    const { world, flushAt } = await lostWindow();
    moveTo(world, flushAt + STALE_QUEUED_SECONDS * 1000);
    const calls: string[] = [];
    const { tracking } = world.adapters;
    const spying = new Proxy(tracking, {
      get(target, name) {
        const member: unknown = Reflect.get(target, name);
        if (typeof member !== 'function') return member;
        return (...args: unknown[]) => {
          calls.push(String(name));
          return member.apply(target, args);
        };
      },
    });
    const result = await sweepLostFlushes({ ...flushDeps(world), tracking: spying }, now(world));
    expect(result).toEqual({ ...none, resent: 1 });
    expect(calls.filter((c) => c.startsWith('list') && c !== 'listEvents')).toEqual(
      Array(16).fill('listStaleMergeFiles'),
    );
  });

  it('CR-036 AC0a a batch file younger than the age limit is not listed', async () => {
    const { world, file } = await lostWindow();
    world.adapters.clock.advanceSeconds(STALE_QUEUED_SECONDS - 1);
    const before = new Date(now(world).getTime() - STALE_QUEUED_SECONDS * 1000).toISOString();
    for (let shard = 0; shard < 16; shard++) {
      const page = await world.adapters.tracking.listStaleMergeFiles(
        shard as RunCounterShard,
        before,
      );
      expect(page.items.map((a) => a.id)).not.toContain(file.id);
    }
    expect(await sweepLostFlushes(flushDeps(world), now(world))).toEqual(none);
  });

  it('CR-036 Q-294 AC0a a counted queued item and a merged file at enveloped are never handled by this sweep', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, numbered());
    const { tracking } = world.adapters;
    const runId = newId(world.adapters.clock);
    const counted = await tracking.createArtifact(TENANT, {
      id: newId(world.adapters.clock),
      kind: 'file',
      direction: 'out',
      stage: 'translated',
      runId,
    });
    const merged = await tracking.createArtifact(TENANT, {
      id: newId(world.adapters.clock),
      kind: 'file',
      direction: 'out',
      stage: 'enveloped',
      runId,
      counted: false,
    });
    world.adapters.clock.advanceSeconds(STALE_QUEUED_SECONDS * 10);
    const sent: Sent[] = [];
    expect(await sweepLostFlushes(flushDeps(world, sent), now(world))).toEqual(none);
    expect(sent).toEqual([]);
    expect(await read(world, counted.id)).toEqual(counted);
    expect(await read(world, merged.id)).toEqual(merged);
  });
});

describe('window batches', () => {
  it('CR-035 Decision 3 REQ-ENG-040 AC1 a window batch whose flush job is lost is flushed by the sweep once flushAt plus the age limit has passed', async () => {
    const { world, file, flushAt, handlers, delivered } = await lostWindow();
    await waitFor(world, handlers, 120, 30);
    expect(delivered).toEqual([]);

    const sent: Sent[] = [];
    moveTo(world, flushAt + STALE_QUEUED_SECONDS * 1000 - 1000);
    expect(await sweepLostFlushes(flushDeps(world, sent), now(world))).toEqual({
      ...none,
      notDue: 1,
    });
    expect(sent).toEqual([]);

    world.adapters.clock.advanceSeconds(1);
    expect(await sweepLostFlushes(flushDeps(world, sent), now(world))).toEqual({
      ...none,
      resent: 1,
    });
    expect(sent).toEqual([
      {
        queue: 'flush',
        job: expect.objectContaining({ artifactId: file.id, stage: 'translated' }),
        delaySeconds: REQUEUE_DELAY_SECONDS,
      },
    ]);
    expect(REQUEUE_DELAY_SECONDS).toBeGreaterThanOrEqual(CLAIM_SECONDS + 1);
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'housekeeping.flush_resent', artifactId: file.id }),
    );
    await waitFor(world, handlers, REQUEUE_DELAY_SECONDS + 30, 30);
    await flushedOnce(world, file, delivered);
    expect((await read(world, file.id)).toPartnerId).toBe(BUYER);
  });

  it('CR-035 AC2 a window over 900 s whose re-delay chain is alive is never sent a job by the sweep', async () => {
    const world = await mergeWorld({ kind: 'window', windowSeconds: 3000 }, numbered());
    const { handlers, delivered } = engine(world.deps);
    const { ids } = await receiveRun(world, three);
    expect(await processAll(world, ids)).toEqual([]);
    const file = await batchFileFor(world, ids[0] ?? '');
    const sent: Sent[] = [];
    for (let passed = 0; passed < 3600; passed += 900) {
      await waitFor(world, handlers, 900, 30);
      const result = await sweepLostFlushes(flushDeps(world, sent), now(world));
      expect(result.resent).toBe(0);
    }
    expect(sent).toEqual([]);
    await flushedOnce(world, file, delivered);
  });

  it('CR-035 AC2 a lost flush of a window over 900 s is not re-sent before flushAt plus the age limit', async () => {
    const { world, file, flushAt, handlers, delivered } = await lostWindow(3000);
    const sent: Sent[] = [];
    while (now(world).getTime() + 900_000 < flushAt + STALE_QUEUED_SECONDS * 1000) {
      await waitFor(world, handlers, 900, 60);
      expect((await sweepLostFlushes(flushDeps(world, sent), now(world))).resent).toBe(0);
    }
    expect(sent).toEqual([]);
    expect(delivered).toEqual([]);
    moveTo(world, flushAt + STALE_QUEUED_SECONDS * 1000);
    expect((await sweepLostFlushes(flushDeps(world, sent), now(world))).resent).toBe(1);
    await waitFor(world, handlers, REQUEUE_DELAY_SECONDS + 30, 30);
    await flushedOnce(world, file, delivered);
  });
});

describe('per-run batches', () => {
  it('CR-031 section 18 AC3 a per-run batch whose completion flush was lost is flushed by the sweep once the run ended the age limit ago', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, numbered());
    const { tracking } = world.adapters;
    const losing = losingFlushes(world);
    const { handlers, delivered } = engine(losing.deps);
    const { runId, ids } = await openRun(world, three);
    expect(await processAll(world, ids, losing.deps)).toEqual([]);
    const file = await batchFileFor(world, ids[0] ?? '');
    world.adapters.clock.advanceSeconds(3600);
    await tracking.sealRun(TENANT, runId);
    await checkRun(losing.deps, TENANT, runId);
    expect(losing.lost.map((j) => j.artifactId)).toEqual([file.id]);
    const run = await tracking.getRun(TENANT, runId);
    expect(run).toMatchObject({ status: 'ok' });
    const endedAt = Date.parse(run?.endedAt ?? '');

    // The file is old enough to be listed, but the run ended only now.
    const sent: Sent[] = [];
    world.adapters.clock.advanceSeconds(60);
    expect(await sweepLostFlushes(flushDeps(world, sent), now(world))).toEqual({
      ...none,
      notDue: 1,
    });
    moveTo(world, endedAt + STALE_QUEUED_SECONDS * 1000 - 1000);
    expect((await sweepLostFlushes(flushDeps(world, sent), now(world))).notDue).toBe(1);
    expect(sent).toEqual([]);

    world.adapters.clock.advanceSeconds(1);
    expect(await sweepLostFlushes(flushDeps(world, sent), now(world))).toEqual({
      ...none,
      resent: 1,
    });
    await waitFor(world, handlers, REQUEUE_DELAY_SECONDS + 30, 30);
    await flushedOnce(world, file, delivered);
    expect(await tracking.getRun(TENANT, runId)).toMatchObject({ status: 'ok' });
  });

  /** Sweeps at growing ages and expects nothing sent, the batch open and the file waiting. */
  async function neverSent(world: World, file: Artifact): Promise<void> {
    const sent: Sent[] = [];
    for (const hours of [1, 6, 48]) {
      world.adapters.clock.advanceSeconds(hours * 3600);
      const result = await sweepLostFlushes(flushDeps(world, sent), now(world));
      expect(result).toEqual({ ...none, notDue: 1 });
    }
    expect(sent).toEqual([]);
    expect((await batchOf(world, file)).batch).toMatchObject({ status: 'open' });
    expect(await read(world, file.id)).toEqual(file);
  }

  it('CR-035 REQ-ENG-003 AC4 the sweep never flushes an open per-run batch of a running, open run', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, numbered());
    const { ids } = await openRun(world, three);
    expect(await processAll(world, ids)).toEqual([]);
    await neverSent(world, await batchFileFor(world, ids[0] ?? ''));
  });

  it('CR-035 REQ-ENG-003 AC4 the sweep never flushes an open per-run batch of a running run with pending work', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, numbered());
    const { runId, ids } = await receiveRun(world, three);
    expect(await processAll(world, ids.slice(0, 2))).toEqual([]);
    const counts = await world.adapters.tracking.getRunCounts(TENANT, runId, { snapshot: true });
    expect(counts.pending).toBeGreaterThan(0);
    await neverSent(world, await batchFileFor(world, ids[0] ?? ''));
  });

  it('CR-035 REQ-ENG-003 AC4 the sweep never flushes an open per-run batch of a running run whose plain count read shows zero', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, numbered());
    const { tracking } = world.adapters;
    const { runId, ids } = await openRun(world, three);
    expect(await processAll(world, ids)).toEqual([]);
    // Sealed, but its completion check has not run yet.
    await tracking.sealRun(TENANT, runId);
    expect((await tracking.getRunCounts(TENANT, runId)).pending).toBe(0);
    expect(await tracking.getRun(TENANT, runId)).toMatchObject({ status: 'running' });
    await neverSent(world, await batchFileFor(world, ids[0] ?? ''));
  });
});

describe('a flush that started (REQ-ENG-005, REQ-ENV-003)', () => {
  it('REQ-ENG-005 REQ-ENV-003 AC7 a batch left flushing with its job lost is flushed by the sweep with the numbers a first flush would use', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, numbered());
    const { tracking } = world.adapters;
    const losing = losingFlushes(world);
    const { runId, ids } = await receiveRun(world, three);
    expect(await processAll(world, ids, losing.deps)).toEqual([]);
    expect(await tracking.getRun(TENANT, runId)).toMatchObject({ status: 'ok' });
    const [job] = losing.lost as [DocumentJob];

    // The flush dies after its second number; the stuck-lease sweep queues the file again, and
    // that job is lost too.
    const crashed = crashAfter(world, 'tracking.allocateCounterRange', 2);
    await createQueueHandler('flush', [flushStage], crashed.deps)([received(job)]);
    const file = await read(world, job.artifactId);
    expect((await batchOf(world, file)).batch).toMatchObject({ status: 'flushing' });
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    await tracking.transitionStatus(TENANT, file.id, {
      from: 'processing',
      to: 'queued',
      expectVersion: file.version,
    });

    const sent: Sent[] = [];
    world.adapters.clock.advanceSeconds(STALE_QUEUED_SECONDS - 1);
    expect((await sweepLostFlushes(flushDeps(world, sent), now(world))).resent).toBe(0);
    world.adapters.clock.advanceSeconds(2);
    expect((await sweepLostFlushes(flushDeps(world, sent), now(world))).resent).toBe(1);
    const { handlers, delivered } = engine(world.deps);
    await waitFor(world, handlers, REQUEUE_DELAY_SECONDS + 30, 30);

    const text = await flushedOnce(world, file, delivered);
    expect(segments(text).find((s) => s[0] === 'ISA')?.[13]).toBe('000000001');
    expect(
      segments(text)
        .filter((s) => s[0] === 'ST')
        .map((s) => s[2]),
    ).toEqual(['0001', '0002', '0003']);
    for (const [level, value] of [
      ['isa', 1n],
      ['gs', 1n],
      ['st', 3n],
    ] as const) {
      expect(await tracking.getCounter(TENANT, `ctl:x12:${level}:${BUYER}`)).toBe(value);
    }
  });
});

describe('concurrency (REQ-ENG-003, section 20)', () => {
  it('REQ-ENG-003 AC8 two overlapping sweeps flush the batch once', async () => {
    const { world, file, flushAt, handlers, delivered, flushes } = await lostWindow();
    moveTo(world, flushAt + STALE_QUEUED_SECONDS * 1000);
    const sent: Sent[] = [];
    const { tracking } = world.adapters;
    let second: Promise<unknown> | undefined;
    // The first sweep reads its page, then the second runs to its end.
    const racing: FlushSweepDeps['tracking'] = new Proxy(tracking, {
      get(target, name) {
        const member: unknown = Reflect.get(target, name);
        if (typeof member !== 'function') return member;
        if (name !== 'listStaleMergeFiles') return member.bind(target);
        return async (...args: Parameters<typeof tracking.listStaleMergeFiles>) => {
          const page = await tracking.listStaleMergeFiles(...args);
          if (page.items.length > 0) {
            second ??= sweepLostFlushes(flushDeps(world, sent), now(world));
            await second;
          }
          return page;
        };
      },
    });
    const first = await sweepLostFlushes(
      { ...flushDeps(world, sent), tracking: racing },
      now(world),
    );
    expect(await second).toEqual({ ...none, resent: 1 });
    expect(first.resent).toBe(0);
    expect(first.skipped + first.notDue).toBe(1);
    expect(sent).toHaveLength(1);
    await waitFor(world, handlers, REQUEUE_DELAY_SECONDS + 30, 30);
    await flushedOnce(world, file, delivered);
    expect(delivered).toHaveLength(1);
    expect(flushes).toHaveLength(1);
  });

  it('REQ-ENG-003 AC8 a late original flush job that arrives while the sweep holds its claim is dropped', async () => {
    const { world, file, flushAt, lost, handlers, delivered } = await lostWindow();
    moveTo(world, flushAt + STALE_QUEUED_SECONDS * 1000);
    const deps = flushDeps(world);
    let arrived: string[] | undefined;
    const late: FlushSweepDeps = {
      ...deps,
      queue: {
        send: async (...args) => {
          // The original job arrives now, while the file is `processing` on the sweep's claim.
          arrived = await createQueueHandler('flush', [flushStage], world.deps)([received(lost)]);
          await deps.queue.send(...args);
        },
      },
    };
    expect((await sweepLostFlushes(late, now(world))).resent).toBe(1);
    expect(arrived).toEqual([]);
    expect(delivered).toEqual([]);
    await waitFor(world, handlers, REQUEUE_DELAY_SECONDS + 30, 30);
    await flushedOnce(world, file, delivered);
    expect(delivered).toHaveLength(1);
  });

  it("REQ-ENG-003 AC8 a late original flush job that arrives after the sweep's move races the sweep's job; the batch is flushed once", async () => {
    const { world, file, flushAt, lost, handlers, delivered, flushes } = await lostWindow();
    moveTo(world, flushAt + STALE_QUEUED_SECONDS * 1000);
    expect((await sweepLostFlushes(flushDeps(world), now(world))).resent).toBe(1);
    expect(await read(world, file.id)).toMatchObject({ status: 'queued' });
    await world.adapters.queue.send('flush', [lost]);
    await waitFor(world, handlers, REQUEUE_DELAY_SECONDS + 30, 30);
    expect(flushes).toHaveLength(2);
    await flushedOnce(world, file, delivered);
    expect(delivered).toHaveLength(1);
  });
});

describe('records that cannot be read', () => {
  it('AC9 a batch file with no MERGE_BATCH event, or whose batch or run does not exist, is counted unknown, logged and left', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, numbered());
    const { tracking, clock } = world.adapters;
    const waiting = async (runId = newId(clock)) =>
      tracking.createArtifact(TENANT, {
        id: newId(clock),
        kind: 'file',
        direction: 'out',
        stage: 'translated',
        runId,
        counted: false,
      });
    const event = (data: Record<string, unknown>) => ({
      at: clock.now().toISOString(),
      level: 'info' as const,
      code: MERGE_BATCH_EVENT_CODE,
      message: 'Merge batch opened',
      data,
    });
    const noEvent = await waiting();
    const noBatch = await waiting();
    await tracking.appendEvents(TENANT, noBatch.id, [
      event({ mergeKey: newId(clock), batchId: newId(clock), legId: 'out', policy: 'window' }),
    ]);
    const noRun = await waiting();
    const mergeKey = newId(clock);
    const batchId = newId(clock);
    await tracking.openMergeBatch(TENANT, mergeKey, { batchId });
    await tracking.appendEvents(TENANT, noRun.id, [
      event({ mergeKey, batchId, legId: 'out', policy: 'per-run' }),
    ]);
    const before = await Promise.all([noEvent, noBatch, noRun].map((a) => read(world, a.id)));
    clock.advanceSeconds(STALE_QUEUED_SECONDS + 1);

    const sent: Sent[] = [];
    expect(await sweepLostFlushes(flushDeps(world, sent), now(world))).toEqual({
      ...none,
      unknown: 3,
    });
    expect(sent).toEqual([]);
    for (const [artifact, reason] of [
      [noEvent, 'no-batch-event'],
      [noBatch, 'no-batch'],
      [noRun, 'no-run'],
    ] as const) {
      expect(world.lines).toContainEqual(
        expect.objectContaining({
          level: 'warn',
          message: 'housekeeping.flush_unknown',
          artifactId: artifact.id,
          reason,
        }),
      );
    }
    expect(await Promise.all(before.map((a) => read(world, a.id)))).toEqual(before);
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'housekeeping.flushes_swept', unknown: 3 }),
    );
  });
});

describe('crash injection (NFR-09, CR-035 "The sweep dies or fails")', () => {
  /** A due lost window flush, swept by a process that dies right after `step` took effect. */
  async function dyingSweep(
    step: 'tracking.takeLease' | 'queue.send' | 'tracking.transitionStatus',
  ) {
    const lost = await lostWindow();
    const { world, flushAt } = lost;
    moveTo(world, flushAt + STALE_QUEUED_SECONDS * 1000);
    const { deps, calls } = crashAfter(world, step);
    const { tracking, queue } = deps.adapters;
    await expect(sweepLostFlushes({ tracking, queue }, now(world))).rejects.toThrow();
    expect(calls).toContain(step);
    return lost;
  }

  it('NFR-09 AC10 a sweep that dies after the claim leaves the file to the stuck-lease sweep; flushed once', async () => {
    const { world, file, handlers, delivered } = await dyingSweep('tracking.takeLease');
    expect(await read(world, file.id)).toMatchObject({ status: 'processing' });
    expect(await sweepLostFlushes(flushDeps(world), now(world))).toEqual(none);
    world.adapters.clock.advanceSeconds(CLAIM_SECONDS + 1);
    const sent: Sent[] = [];
    expect((await sweepExpiredLeases(sweepDeps(world, sent), now(world))).requeued).toBe(1);
    expect(sent.map((s) => [s.queue, s.job.artifactId])).toEqual([['flush', file.id]]);
    await waitFor(world, handlers, REQUEUE_DELAY_SECONDS + 30, 30);
    await flushedOnce(world, file, delivered);
  });

  it('NFR-09 AC10 a sweep that dies after the send leaves the delayed job to take the lease; flushed once', async () => {
    const { world, file, handlers, delivered } = await dyingSweep('queue.send');
    expect(await read(world, file.id)).toMatchObject({ status: 'processing' });
    await waitFor(world, handlers, REQUEUE_DELAY_SECONDS + 30, 30);
    await flushedOnce(world, file, delivered);
  });

  it('NFR-09 AC10 a sweep that dies after the move leaves the file queued with its job in flight; flushed once', async () => {
    const { world, file, handlers, delivered } = await dyingSweep('tracking.transitionStatus');
    expect(await read(world, file.id)).toMatchObject({ status: 'queued' });
    expect((await sweepLostFlushes(flushDeps(world), now(world))).resent).toBe(0);
    await waitFor(world, handlers, REQUEUE_DELAY_SECONDS + 30, 30);
    await flushedOnce(world, file, delivered);
  });
});

describe('the every15m pass', () => {
  it('WP-306c one 15-minute pass re-sends a lost flush job and logs housekeeping.flushes_swept', async () => {
    const { world, file, flushAt, handlers, delivered } = await lostWindow();
    moveTo(world, flushAt + STALE_QUEUED_SECONDS * 1000);
    const sent: Sent[] = [];
    expect(await runHousekeeping(housekeepingDeps(world, sent), 'every15m')).toMatchObject({
      queuedResent: 0,
      flushResent: 1,
      flushSkipped: 0,
      flushNotDue: 0,
      flushUnknown: 0,
    });
    expect(sent.map((s) => [s.queue, s.job.artifactId])).toEqual([['flush', file.id]]);
    expect(world.lines).toContainEqual(
      expect.objectContaining({
        message: 'housekeeping.flushes_swept',
        resent: 1,
        skipped: 0,
        notDue: 0,
        unknown: 0,
      }),
    );
    await waitFor(world, handlers, REQUEUE_DELAY_SECONDS + 30, 30);
    await flushedOnce(world, file, delivered);
  });

  it('WP-306c the lost-flush sweep runs when the queued sweep fails, and the pass finishes when it fails', async () => {
    const { world, flushAt } = await lostWindow();
    moveTo(world, flushAt + STALE_QUEUED_SECONDS * 1000);
    const { tracking } = world.adapters;
    const failing = (name: 'listStaleQueued' | 'listStaleMergeFiles') =>
      new Proxy(tracking, {
        get(target, prop) {
          if (prop === name) {
            return async () => {
              throw new Error(`${name} down`);
            };
          }
          const member: unknown = Reflect.get(target, prop);
          return typeof member === 'function' ? member.bind(target) : member;
        },
      });
    const sent: Sent[] = [];
    await expect(
      runHousekeeping(
        housekeepingDeps(world, sent, { tracking: failing('listStaleQueued') }),
        'every15m',
      ),
    ).rejects.toThrow('listStaleQueued down');
    expect(sent.map((s) => s.queue)).toEqual(['flush']);

    await expect(
      runHousekeeping(
        housekeepingDeps(world, [], { tracking: failing('listStaleMergeFiles') }),
        'every15m',
      ),
    ).rejects.toThrow('listStaleMergeFiles down');
    expect(world.lines).toContainEqual(
      expect.objectContaining({ level: 'error', message: 'housekeeping.flushes_failed' }),
    );
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'housekeeping.done', failed: 1, flushResent: 0 }),
    );
  });

  it('CR-035 AC13 WP-306c the lost-flush sweep takes the age-limit override', async () => {
    const { world, flushAt } = await lostWindow();
    moveTo(world, flushAt + 61_000);
    expect(
      await runHousekeeping(housekeepingDeps(world, [], { staleQueuedSeconds: 60 }), 'every15m'),
    ).toMatchObject({ flushResent: 1 });
    await expect(
      sweepLostFlushes(flushDeps(world), now(world), { staleQueuedSeconds: 0 }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });
});
