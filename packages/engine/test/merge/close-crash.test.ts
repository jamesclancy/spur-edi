// WP-325: a join that dies between `closeMergeBatch` and the flush `queue.send` of a batch it closed
// by the cap (deliverable 1), and the generation a `window` join starts at when it is handed an open
// batch of an earlier slot (deliverable 2). Section 8 stage 4, CR-036, CR-040.
import type { DocumentJob, MergePolicy } from '@spur/domain';
import { childId, newId } from '@spur/domain';
import type { Artifact, ScriptOutputDocument } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { commitMerges } from '../../src/envelope/merge.ts';
import {
  batchIdOf,
  LEASE_SECONDS,
  MERGED_EVENT_CODE,
  mergeFileIdOf,
  mergeKeyOf,
  REQUEUE_DELAY_SECONDS,
  STALE_QUEUED_SECONDS,
  sweepLostFlushes,
} from '../../src/index.ts';
import { checkRun } from '../../src/runs/complete.ts';
import { ordersFile, x12Order } from '../envelope/support.ts';
import { crashAfter, events, TENANT, type World } from '../framework/support.ts';
import { flushDeps, type Sent } from '../housekeeping/support.ts';
import { CHANNEL } from '../parse/support.ts';
import {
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

const po = (n: number) => `PO-${String(n).padStart(3, '0')}`;
const orders = (text: string) => segments(text).flatMap((s) => (s[0] === 'ZHD' ? [s[1]] : []));
/** The orders of each delivered file, sorted, the files in order of their first order. */
const ordersOf = (files: readonly { text: string }[]) =>
  files.map((f) => orders(f.text).sort()).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
/** Four X12 orders from the one inbound file, the same on each run of its mapping. */
const fourOrders = (): (() => ScriptOutputDocument[]) => () =>
  [1, 2, 3, 4].map((i) => x12Order(po(i)));

/** A run that its starter keeps open, with one received inbound file. */
async function openRun(world: World): Promise<{ runId: string; ids: string[] }> {
  const { tracking, blobs, clock } = world.adapters;
  const runId = newId(clock);
  await tracking.createRun(TENANT, {
    id: runId,
    trigger: 'event',
    startedAt: clock.now().toISOString(),
    open: true,
  });
  const id = newId(clock);
  const key = `t/${TENANT}/in/2026/12/25/${id}`;
  const bytes = Buffer.from(ordersFile());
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
  return { runId, ids: [id] };
}

/** Puts a leased file back to `queued`, as the stuck-lease sweep (WP-311) does. */
async function requeue(world: World, id: string): Promise<void> {
  const { tracking } = world.adapters;
  const leased = await tracking.getArtifact(TENANT, id);
  expect(leased?.status).toBe('processing');
  await tracking.transitionStatus(TENANT, id, {
    from: 'processing',
    to: 'queued',
    expectVersion: leased?.version ?? 0,
  });
}

/**
 * Runs the inbound file's process job until it dies right after its first `closeMergeBatch`: the
 * batch the cap closed is `flushing`, and its flush job was never sent. Returns that batch's file.
 */
async function dieAfterClose(world: World, inboundId: string): Promise<Artifact> {
  const crashed = crashAfter(world, 'tracking.closeMergeBatch', 1);
  expect(await processAll(world, [inboundId], crashed.deps)).toEqual([`m-${inboundId}`]);
  const close = crashed.calls.indexOf('tracking.closeMergeBatch');
  expect(close).toBeGreaterThanOrEqual(0);
  expect(crashed.calls.slice(close + 1)).toEqual([]);

  const { tracking } = world.adapters;
  // The fourth document never joined; any of the other three links to the batch file.
  const links: string[] = [];
  for (const document of await outboundDocuments(world, inboundId)) {
    const { items } = await tracking.listChildren(TENANT, document.id);
    links.push(...items.filter((l) => l.kind === 'file').map((l) => l.childId));
  }
  expect(links).toHaveLength(3);
  expect(new Set(links).size).toBe(1);
  const file = await tracking.getArtifact(TENANT, links[0] ?? '');
  if (file === null) throw new Error('no batch file');
  const { batch } = await batchOf(world, file);
  expect(batch).toMatchObject({ status: 'flushing', memberCount: 3 });
  expect(file).toMatchObject({ status: 'queued', stage: 'translated' });
  return file;
}

/** The file was flushed once: one MERGED event, and it ended `ok` at `enveloped`. */
async function flushedOnce(world: World, file: Artifact): Promise<void> {
  const merged = (await events(world, file.id)).filter((e) => e.code === MERGED_EVENT_CODE);
  expect(merged).toHaveLength(1);
  expect(await world.adapters.tracking.getArtifact(TENANT, file.id)).toMatchObject({
    status: 'ok',
    stage: 'enveloped',
  });
  expect((await batchOf(world, file)).batch).toMatchObject({
    status: 'flushed',
    memberCount: 3,
  });
}

const flushesOf = (sent: readonly { job: DocumentJob }[], file: Artifact) =>
  sent.filter((s) => s.job.artifactId === file.id);

describe('a join that dies between the close and the flush send (WP-325 deliverable 1)', () => {
  it('CR-040 CR-036 REQ-ENG-003 WP-325 AC1 a capped batch closed before its flush send is flushed once by the lost-flush sweep', async () => {
    const world = await mergeWorld({ kind: 'per-run', maxDocuments: 3 }, fourOrders());
    // The run stays open, so only the sweep can flush the closed batch.
    const { runId, ids } = await openRun(world);
    const [inbound] = ids as [string];
    const file0 = await dieAfterClose(world, inbound);

    // The process job runs again: the three members are left out, the fourth joins generation 1,
    // and nothing sends the lost flush job of generation 0.
    const recorded = losingFlushes(world, () => false);
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    await requeue(world, inbound);
    expect(await processAll(world, ids, recorded.deps)).toEqual([]);
    const { mergeKey } = await batchOf(world, file0);
    const gen1 = await world.adapters.tracking.getMergeBatch(
      TENANT,
      mergeKey,
      batchIdOf(mergeKey, 0, 1),
    );
    expect(gen1).toMatchObject({ status: 'open', memberCount: 1 });
    const { handlers, delivered } = engine(recorded.deps);
    await pumpAll(world, handlers);
    expect(flushesOf(recorded.sent, file0)).toEqual([]);
    expect(delivered).toEqual([]);

    // Not before the file is overdue.
    const sent: Sent[] = [];
    const now = () => world.adapters.clock.now();
    expect((await sweepLostFlushes(flushDeps(world, sent), now())).resent).toBe(0);
    world.adapters.clock.advanceSeconds(STALE_QUEUED_SECONDS + 1);
    expect((await sweepLostFlushes(flushDeps(world, sent), now())).resent).toBe(1);
    expect(sent.map((s) => s.job.artifactId)).toEqual([file0.id]);
    await waitFor(world, handlers, REQUEUE_DELAY_SECONDS + 30, 30);

    const files = await deliveredFiles(world, delivered);
    expect(ordersOf(files)).toEqual([[po(1), po(2), po(3)]]);
    await flushedOnce(world, file0);
    // A later sweep finds nothing to send for it.
    world.adapters.clock.advanceSeconds(STALE_QUEUED_SECONDS + 1);
    expect((await sweepLostFlushes(flushDeps(world, sent), now())).resent).toBe(0);
    expect(sent).toHaveLength(1);

    // The run's end flushes generation 1; generation 0 is not flushed again.
    const { tracking } = world.adapters;
    await tracking.sealRun(TENANT, runId);
    await checkRun(recorded.deps, TENANT, runId);
    await pumpAll(world, handlers);
    const all = await deliveredFiles(world, delivered);
    expect(ordersOf(all)).toEqual([[po(1), po(2), po(3)], [po(4)]]);
    await flushedOnce(world, file0);
    expect(world.adapters.queue.deadLetters('flush')).toEqual([]);
  });

  it('CR-040 REQ-ENG-040 REQ-ENG-005 WP-325 AC2 per-run: a capped batch closed before its flush send is flushed once by the run completion hook', async () => {
    const world = await mergeWorld({ kind: 'per-run', maxDocuments: 3 }, fourOrders());
    const { runId, ids } = await receiveRun(world);
    const [inbound] = ids as [string];
    const file0 = await dieAfterClose(world, inbound);
    expect(await world.adapters.tracking.getRun(TENANT, runId)).toMatchObject({
      status: 'running',
    });

    // The process job runs again and completes the run; the completion check flushes both batches.
    const recorded = losingFlushes(world, () => false);
    const { handlers, delivered, flushes } = engine(recorded.deps);
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    await requeue(world, inbound);
    expect(await processAll(world, ids, recorded.deps)).toEqual([]);
    await pumpAll(world, handlers);

    expect(flushesOf(recorded.sent, file0)).toHaveLength(1);
    expect(flushes.filter((j) => j.artifactId === file0.id)).toHaveLength(1);
    const files = await deliveredFiles(world, delivered);
    expect(ordersOf(files)).toEqual([[po(1), po(2), po(3)], [po(4)]]);
    await flushedOnce(world, file0);
    expect(await world.adapters.tracking.getRun(TENANT, runId)).toMatchObject({ status: 'ok' });
    expect(world.adapters.queue.deadLetters('flush')).toEqual([]);
  });

  it('CR-040 REQ-ENG-040 REQ-ENG-005 WP-325 AC2 window: a capped batch closed before its flush send is flushed once by its delayed window job', async () => {
    const world = await mergeWorld(
      { kind: 'window', windowSeconds: 60, maxDocuments: 3 },
      fourOrders(),
    );
    const { ids } = await receiveRun(world);
    const [inbound] = ids as [string];
    const file0 = await dieAfterClose(world, inbound);

    // The job the batch sent when it opened, delayed to the window's end, flushes it.
    const { handlers, delivered, flushes } = engine(world.deps);
    await pumpAll(world, handlers);
    expect(delivered).toEqual([]);
    await waitFor(world, handlers, 90, 10);
    expect(flushes.filter((j) => j.artifactId === file0.id)).toHaveLength(1);
    expect(ordersOf(await deliveredFiles(world, delivered))).toEqual([[po(1), po(2), po(3)]]);
    await flushedOnce(world, file0);

    // The process job runs again: the fourth document joins a batch of the current window.
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    await requeue(world, inbound);
    expect(await processAll(world, ids)).toEqual([]);
    await waitFor(world, handlers, 120, 10);
    const files = await deliveredFiles(world, delivered);
    expect(ordersOf(files)).toEqual([[po(1), po(2), po(3)], [po(4)]]);
    expect(flushes.filter((j) => j.artifactId === file0.id)).toHaveLength(1);
    await flushedOnce(world, file0);
    expect(world.adapters.queue.deadLetters('flush')).toEqual([]);
  });
});

describe('the generation of a window join (WP-325 deliverable 2)', () => {
  it('REQ-ENG-005 CR-040 WP-325 AC3 a window join handed a full open batch of the previous slot opens generation 0 of the current slot', async () => {
    type WindowPolicy = Extract<MergePolicy, { kind: 'window' }>;
    const window = (maxDocuments: number): WindowPolicy => ({
      kind: 'window',
      windowSeconds: 60,
      maxDocuments,
    });
    const world = await mergeWorld(window(5), () => []);
    const { tracking, clock } = world.adapters;
    const { runId } = await receiveRun(world);
    const merge = (i: number, policy: WindowPolicy) => ({
      documentId: childId(runId, 'translated', i),
      size: 10,
      ref: { key: `t/${TENANT}/chunk`, offset: i * 10, length: 10 },
      leg: { id: 'out', channelId: 'c-out', mergePolicy: policy },
      file: { editype: 'x12' as const, test: false },
    });
    const input = {
      adapters: world.adapters,
      artifact: { tenantId: TENANT, runId },
      trace: { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' },
    } as unknown as Parameters<typeof commitMerges>[0];
    const mergeKey = mergeKeyOf({
      policy: 'window',
      legId: 'out',
      editype: 'x12',
      test: false,
      runId,
    });

    // Slot s: three documents under a cap of five leave the batch open.
    const slot = Math.floor(clock.now().getTime() / 60_000);
    await commitMerges(
      input,
      [0, 1, 2].map((i) => merge(i, window(5))),
    );
    const previous = batchIdOf(mergeKey, slot, 0);
    expect(await tracking.getMergeBatch(TENANT, mergeKey, previous)).toMatchObject({
      status: 'open',
      memberCount: 3,
    });

    // Slot s + 1, before the window job ran, the cap is now three: the open batch is full.
    clock.advanceSeconds(60);
    expect(Math.floor(clock.now().getTime() / 60_000)).toBe(slot + 1);
    await commitMerges(input, [merge(3, window(3))]);
    expect(await tracking.getMergeBatch(TENANT, mergeKey, previous)).toMatchObject({
      status: 'flushing',
      memberCount: 3,
    });
    expect(
      await tracking.getMergeBatch(TENANT, mergeKey, batchIdOf(mergeKey, slot + 1, 0)),
    ).toMatchObject({ status: 'open', memberCount: 1 });
    expect(await tracking.getMergeBatch(TENANT, mergeKey, batchIdOf(mergeKey, slot + 1, 1))).toBe(
      null,
    );
    // The new batch's file names it.
    const file = await tracking.getArtifact(
      TENANT,
      mergeFileIdOf(mergeKey, batchIdOf(mergeKey, slot + 1, 0)),
    );
    expect(file).toMatchObject({ status: 'queued', stage: 'translated' });
  });
});
