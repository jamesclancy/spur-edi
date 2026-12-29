// WP-306c deliverable 1: the flush stage holds back an early flush of an open `per-run` batch while
// its run may still add documents (section 8 stage 4, CR-031), and the normal paths are unchanged.
import { type DocumentJob, newId } from '@spur/domain';
import type { Artifact } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { MAX_JOB_DELAY_SECONDS } from '../../src/envelope/merge.ts';
import {
  createQueueHandler,
  type EngineDeps,
  flushStage,
  MERGE_BATCH_EVENT_CODE,
  MERGED_EVENT_CODE,
} from '../../src/index.ts';
import { checkRun } from '../../src/runs/complete.ts';
import { ordersFile, x12Order } from '../envelope/support.ts';
import { events, jobFor, received, TENANT, type World } from '../framework/support.ts';
import { CHANNEL } from '../parse/support.ts';
import {
  batchFileOf,
  batchOf,
  deliveredFiles,
  engine,
  losingFlushes,
  mergeWorld,
  outboundDocuments,
  processAll,
  pumpAll,
  receiveRun,
  segments,
  waitFor,
} from './support.ts';

const numbered = () => {
  let n = 0;
  return () => [x12Order(`PO-${String(++n).padStart(3, '0')}`)];
};
const orders = (text: string) => segments(text).flatMap((s) => (s[0] === 'ZHD' ? [s[1]] : []));

/** A received inbound file in `runId`. */
async function addFile(world: World, runId: string, ref: string): Promise<string> {
  const { tracking, blobs, clock } = world.adapters;
  const id = newId(clock);
  const key = `t/${TENANT}/in/2026/12/24/${id}`;
  const bytes = Buffer.from(ordersFile(false, ref));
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
  return id;
}

/** A run that its starter keeps open, so it cannot complete until it is sealed. */
async function openRun(world: World): Promise<string> {
  const { tracking, clock } = world.adapters;
  const runId = newId(clock);
  await tracking.createRun(TENANT, {
    id: runId,
    trigger: 'event',
    startedAt: clock.now().toISOString(),
    open: true,
  });
  return runId;
}

async function waitingFile(world: World, inboundId: string): Promise<Artifact> {
  const [document] = await outboundDocuments(world, inboundId);
  const file = await batchFileOf(world, document?.id ?? '');
  expect(file).toMatchObject({ status: 'queued', stage: 'translated' });
  return file;
}

const flushJob = (file: Artifact): DocumentJob =>
  jobFor(file.id, { stage: 'translated', runId: file.runId }) as DocumentJob;

/** Runs one flush message now, outside the queue. */
async function flushNow(deps: EngineDeps, file: Artifact): Promise<string[]> {
  return createQueueHandler('flush', [flushStage], deps)([received(flushJob(file))]);
}

describe('the per-run guard in the flush stage (WP-306c)', () => {
  it('CR-031 AC5 a flush job that reaches an open per-run batch of an open run is held, and a later document still joins', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, numbered());
    const { tracking } = world.adapters;
    const runId = await openRun(world);
    const first = await addFile(world, runId, '1');
    expect(await processAll(world, [first])).toEqual([]);
    const file = await waitingFile(world, first);

    const recorded = losingFlushes(world, () => false);
    expect(await flushNow(recorded.deps, file)).toEqual([]);
    const held = (await tracking.getArtifact(TENANT, file.id)) as Artifact;
    expect(held).toMatchObject({ status: 'queued', stage: 'translated' });
    expect(held.version).toBe(file.version + 2);
    expect((await batchOf(world, file)).batch).toMatchObject({ status: 'open', memberCount: 1 });
    expect(recorded.sent).toEqual([
      {
        job: expect.objectContaining({ artifactId: file.id, attempt: 0 }),
        delaySeconds: MAX_JOB_DELAY_SECONDS,
      },
    ]);
    expect((await events(world, file.id)).map((e) => e.code)).not.toContain(MERGED_EVENT_CODE);

    // A document that finishes later joins the same batch.
    const second = await addFile(world, runId, '2');
    expect(await processAll(world, [second])).toEqual([]);
    const [doc2] = await outboundDocuments(world, second);
    expect((await batchFileOf(world, doc2?.id ?? '')).id).toBe(file.id);
    expect((await batchOf(world, file)).batch).toMatchObject({ status: 'open', memberCount: 2 });

    // The run's completion flushes it with every member.
    const { handlers, delivered } = engine(world.deps);
    await tracking.sealRun(TENANT, runId);
    await checkRun(world.deps, TENANT, runId);
    await pumpAll(world, handlers);
    const files = await deliveredFiles(world, delivered);
    expect(files).toHaveLength(1);
    expect(orders(files[0]?.text ?? '').sort()).toEqual(['PO-001', 'PO-002']);
    // The held job comes back after its delay and is dropped: the file is done.
    await waitFor(world, handlers, MAX_JOB_DELAY_SECONDS + 60, 60);
    expect(delivered).toHaveLength(1);
    expect(world.adapters.queue.deadLetters('flush')).toEqual([]);
  });

  it('CR-031 AC5 a flush job that reaches an open per-run batch of a run with pending work is held until the run completes', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, numbered());
    const { runId, ids } = await receiveRun(world, [
      ordersFile(false, '1'),
      ordersFile(false, '2'),
    ]);
    const [first, second] = ids as [string, string];
    expect(await processAll(world, [first])).toEqual([]);
    const file = await waitingFile(world, first);
    expect((await world.adapters.tracking.getRun(TENANT, runId))?.open).not.toBe(true);
    expect(
      (await world.adapters.tracking.getRunCounts(TENANT, runId, { snapshot: true })).pending,
    ).toBeGreaterThan(0);

    expect(await flushNow(world.deps, file)).toEqual([]);
    expect((await batchOf(world, file)).batch).toMatchObject({ status: 'open', memberCount: 1 });

    const { handlers, delivered } = engine(world.deps);
    expect(await processAll(world, [second])).toEqual([]);
    await pumpAll(world, handlers);
    const files = await deliveredFiles(world, delivered);
    expect(files).toHaveLength(1);
    expect(orders(files[0]?.text ?? '').sort()).toEqual(['PO-001', 'PO-002']);
    expect(await world.adapters.tracking.getRun(TENANT, runId)).toMatchObject({ status: 'ok' });
  });

  it('WP-306c a flushing per-run batch is never held back, even while its run is running and open', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, numbered());
    const runId = await openRun(world);
    const first = await addFile(world, runId, '1');
    await processAll(world, [first]);
    const file = await waitingFile(world, first);
    const ref = await batchOf(world, file);
    // A flush started on the batch, then died; its file is queued again.
    await world.adapters.tracking.closeMergeBatch(TENANT, ref.mergeKey, ref.batchId, 'flushing');

    const { handlers, delivered } = engine(world.deps);
    expect(await flushNow(world.deps, file)).toEqual([]);
    await pumpAll(world, handlers);
    expect(await deliveredFiles(world, delivered)).toHaveLength(1);
    expect((await batchOf(world, file)).batch).toMatchObject({ status: 'flushed' });
  });

  it('WP-306c Q-305 a flush job for an open per-run batch whose run does not exist flushes nothing', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, numbered());
    const { tracking, clock } = world.adapters;
    const mergeKey = newId(clock);
    const batchId = newId(clock);
    await tracking.openMergeBatch(TENANT, mergeKey, { batchId });
    const file = await tracking.createArtifact(TENANT, {
      id: newId(clock),
      kind: 'file',
      direction: 'out',
      stage: 'translated',
      runId: newId(clock),
      counted: false,
    });
    await tracking.appendEvents(TENANT, file.id, [
      {
        at: clock.now().toISOString(),
        level: 'info',
        code: MERGE_BATCH_EVENT_CODE,
        message: 'Merge batch opened',
        data: { mergeKey, batchId, legId: 'out', policy: 'per-run' },
      },
    ]);
    await flushNow(world.deps, file);
    expect(await tracking.getMergeBatch(TENANT, mergeKey, batchId)).toMatchObject({
      status: 'open',
    });
    const after = await tracking.getArtifact(TENANT, file.id);
    expect(after?.stage).toBe('translated');
    expect(after?.status).not.toBe('ok');
    expect((await events(world, file.id)).map((e) => e.code)).not.toContain(MERGED_EVENT_CODE);
  });

  it('CR-031 AC6 the completion hook flush runs while the run is running, not open, at snapshot zero', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, numbered());
    const { tracking, queue } = world.adapters;
    const { runId, ids } = await receiveRun(world, [
      ordersFile(false, '1'),
      ordersFile(false, '2'),
    ]);
    const statusAtFlush: string[] = [];
    // The flush job runs as soon as it is sent: before the completion check completes the run.
    const eager: EngineDeps = {
      ...world.deps,
      adapters: {
        ...world.deps.adapters,
        queue: {
          send: async (name, jobs, opts) => {
            if (name !== 'flush') return queue.send(name, jobs, opts);
            statusAtFlush.push((await tracking.getRun(TENANT, runId))?.status ?? 'none');
            await createQueueHandler(
              'flush',
              [flushStage],
              world.deps,
            )(jobs.map((job, i) => received(job, 1, `f-${i}`)));
          },
        },
      },
    };
    expect(await processAll(world, ids, eager)).toEqual([]);
    expect(statusAtFlush).toEqual(['running']);
    const { handlers, delivered } = engine(world.deps);
    await pumpAll(world, handlers);
    const files = await deliveredFiles(world, delivered);
    expect(files).toHaveLength(1);
    expect(orders(files[0]?.text ?? '').sort()).toEqual(['PO-001', 'PO-002']);
    const [doc] = await outboundDocuments(world, ids[0] ?? '');
    const file = await batchFileOf(world, doc?.id ?? '');
    expect(file).toMatchObject({ status: 'ok', stage: 'enveloped' });
    expect(await tracking.getRun(TENANT, runId)).toMatchObject({ status: 'ok' });
  });
});
