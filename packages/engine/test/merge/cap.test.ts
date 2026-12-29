// WP-306e: the merge batch cap in documents and bytes (CR-040 section 1, option B). A document that
// would take a batch over `maxDocuments` or `maxBytes` closes it, the closed batch is flushed at
// once, and the document joins the next generation of the same slot.
import { asDocumentJob, childId, type DocumentJob, type MergePolicy } from '@spur/domain';
import type { MergeBatch, ScriptOutputDocument } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { commitMerges } from '../../src/envelope/merge.ts';
import {
  batchIdOf,
  type EngineDeps,
  LEASE_SECONDS,
  MERGED_EVENT_CODE,
  mergeFileIdOf,
  mergeKeyOf,
} from '../../src/index.ts';
import { ordersFile, x12Order } from '../envelope/support.ts';
import { crashAfter, events, TENANT, type World } from '../framework/support.ts';
import { documentsOf } from '../parse/support.ts';
import { jsonOrder } from '../translate/support.ts';
import {
  batchOf,
  deliveredFiles,
  engine,
  mergeWorld,
  outboundDocuments,
  processAll,
  pumpAll,
  receiveRun,
  segments,
  waitFor,
} from './support.ts';

const orders = (text: string) => segments(text).flatMap((s) => (s[0] === 'ZHD' ? [s[1]] : []));
const po = (n: number) => `PO-${String(n).padStart(3, '0')}`;
/** `count` X12 orders numbered from `from`, all of the same size. */
const x12Orders = (count: number, from = 1) =>
  Array.from({ length: count }, (_, i) => x12Order(po(from + i)));

/** Calls each mapping in turn: the first inbound file gets `lists[0]`, the next `lists[1]`. */
const inTurn = (...lists: ScriptOutputDocument[][]) => {
  let n = 0;
  return () => lists[Math.min(n++, lists.length - 1)] ?? [];
};

/** Deps whose queue records each flush job with its delay, and the run's state when it was sent. */
function recordingFlushes(world: World, runId?: string) {
  const { queue, tracking } = world.adapters;
  const sent: { job: DocumentJob; delaySeconds: number; runStatus?: string; pending?: number }[] =
    [];
  const send = queue.send.bind(queue);
  queue.send = async (name, jobs, opts) => {
    if (name === 'flush') {
      for (const job of jobs) {
        const run = runId === undefined ? null : await tracking.getRun(TENANT, runId);
        const counts =
          runId === undefined
            ? undefined
            : await tracking.getRunCounts(TENANT, runId, { snapshot: true });
        sent.push({
          job: asDocumentJob(job),
          delaySeconds: opts?.delaySeconds ?? 0,
          ...(run === null ? {} : { runStatus: run.status }),
          ...(counts === undefined ? {} : { pending: counts.pending }),
        });
      }
    }
    return send(name, jobs, opts);
  };
  return sent;
}

/** The merge key of the batches the inbound file's documents joined, from one that merged. */
async function keyOf(world: World, inboundId: string) {
  for (const doc of await outboundDocuments(world, inboundId)) {
    const [file] = (await documentsOf(world, doc.id)).filter((a) => a.kind === 'file');
    if (file !== undefined) return (await batchOf(world, file)).mergeKey;
  }
  throw new Error(`no document of ${inboundId} merged`);
}

/** Every generation of the slot, in order, with its member document ids. */
async function generations(
  world: World,
  mergeKey: string,
  slot = 0,
): Promise<{ batch: MergeBatch; members: string[] }[]> {
  const { tracking } = world.adapters;
  const out: { batch: MergeBatch; members: string[] }[] = [];
  for (let g = 0; ; g++) {
    const batch = await tracking.getMergeBatch(TENANT, mergeKey, batchIdOf(mergeKey, slot, g));
    if (batch === null) return out;
    const members: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await tracking.listMergeMembers(
        TENANT,
        mergeKey,
        batch.batchId,
        cursor === undefined ? {} : { cursor },
      );
      members.push(...page.items.map((m) => m.artifactId));
      cursor = page.cursor;
    } while (cursor !== undefined);
    out.push({ batch, members });
  }
}

/** The outbound document made from output `i` of the mapping for the inbound file. */
async function outputIds(world: World, inboundId: string, count: number): Promise<string[]> {
  const docs = await outboundDocuments(world, inboundId);
  const parent = docs[0]?.parentIds[0] ?? '';
  return Array.from({ length: count }, (_, i) => childId(parent, 'translated', i));
}

/** The serialized size of a document as the envelope step measures it (a member's `size`). */
async function sizeOf(output: ScriptOutputDocument): Promise<number> {
  const world = await mergeWorld({ kind: 'per-run' }, () => [output]);
  const { ids } = await receiveRun(world);
  await processAll(world, ids);
  const [first] = await generations(world, await keyOf(world, ids[0] ?? ''));
  return first?.batch.bytes ?? 0;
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

describe('the cap in documents', () => {
  it('CR-040 REQ-ENG-040 AC1 a full batch closes and the next document joins generation 1', async () => {
    const world = await mergeWorld({ kind: 'per-run', maxDocuments: 3 }, () => x12Orders(7));
    const { runId, ids } = await receiveRun(world);
    const sent = recordingFlushes(world, runId);
    expect(await processAll(world, ids)).toEqual([]);

    const mergeKey = await keyOf(world, ids[0] ?? '');
    const gens = await generations(world, mergeKey);
    expect(gens.map((g) => g.batch.memberCount)).toEqual([3, 3, 1]);
    expect(gens.map((g) => g.members.length)).toEqual([3, 3, 1]);
    expect(gens.map((g) => g.batch.status)).toEqual(['flushing', 'flushing', 'open']);
    // Input order decides the batch: outputs 0-2, 3-5 and 6.
    const docs = await outputIds(world, ids[0] ?? '', 7);
    expect(gens.map((g) => [...g.members].sort())).toEqual(
      [docs.slice(0, 3), docs.slice(3, 6), docs.slice(6)].map((d) => [...d].sort()),
    );
    // Generations 0 and 1 got their flush job at once, while the job still held its run open; the
    // run's completion hook sends one again to every batch file of the run, generation 2 included.
    const fileOf = (g: number) => mergeFileIdOf(mergeKey, gens[g]?.batch.batchId ?? '');
    for (const g of [0, 1]) {
      expect(sent.find((s) => s.job.artifactId === fileOf(g))).toMatchObject({
        delaySeconds: 0,
        runStatus: 'running',
        pending: 1,
      });
    }
    expect(sent.find((s) => s.job.artifactId === fileOf(2))).toMatchObject({ pending: 0 });

    const { handlers, delivered } = engine(world.deps);
    await pumpAll(world, handlers);
    const files = await deliveredFiles(world, delivered);
    expect(files.map((f) => orders(f.text).sort()).sort()).toEqual([
      [po(1), po(2), po(3)],
      [po(4), po(5), po(6)],
      [po(7)],
    ]);
    expect((await generations(world, mergeKey)).map((g) => g.batch.status)).toEqual([
      'flushed',
      'flushed',
      'flushed',
    ]);
    const out = await outboundDocuments(world, ids[0] ?? '');
    expect(out.every((d) => d.status === 'ok')).toBe(true);
    expect(await world.adapters.tracking.getRun(TENANT, runId)).toMatchObject({ status: 'ok' });
  });

  it('CR-040 REQ-ENG-040 AC1 a batch filled to the cap exactly is closed, and a later document opens the next', async () => {
    const world = await mergeWorld(
      { kind: 'per-run', maxDocuments: 3 },
      inTurn(x12Orders(3), x12Orders(1, 4)),
    );
    const { ids } = await receiveRun(world, [ordersFile(), ordersFile(false, '2')]);
    expect(await processAll(world, [ids[0] ?? ''])).toEqual([]);
    const mergeKey = await keyOf(world, ids[0] ?? '');
    expect((await generations(world, mergeKey)).map((g) => g.batch.status)).toEqual(['flushing']);
    expect(await processAll(world, [ids[1] ?? ''])).toEqual([]);
    expect(
      (await generations(world, mergeKey)).map((g) => [g.batch.status, g.batch.memberCount]),
    ).toEqual([
      ['flushing', 3],
      ['open', 1],
    ]);
  });
});

describe('re-runs', () => {
  // Writes of a process job of 7 documents with `maxDocuments: 3`: each generation opens its batch,
  // creates its file (child write 1 per batch), links the documents (child write 2 per batch), adds
  // the run index entry and then the documents; the first two generations are closed.
  it.each([
    ['tracking.openMergeBatch', 1],
    ['tracking.writeChildGroups', 3],
    ['tracking.addMergeMember', 1],
    ['tracking.addMergeMember', 3],
    ['tracking.addMergeMember', 4],
    ['tracking.closeMergeBatch', 1],
    ['queue.send', 1],
    ['tracking.openMergeBatch', 4],
    ['tracking.addMergeMember', 6],
    ['tracking.closeMergeBatch', 2],
    ['tracking.addMergeMember', 9],
  ] as const)(
    'CR-040 REQ-ENG-005 AC2 a process job that dies after %s #%i joins every document to the same batch on its re-run',
    async (step, nth) => {
      const world = await mergeWorld({ kind: 'per-run', maxDocuments: 3 }, () => x12Orders(7));
      const { ids } = await receiveRun(world);
      const crashed = crashAfter(world, step, nth);
      await processAll(world, ids, crashed.deps);
      // Adds run 25 at a time, so a few more may have started before the crash.
      expect(crashed.calls.filter((c) => c === step).length).toBeGreaterThanOrEqual(nth);

      world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
      for (const id of ids) await requeue(world, id);
      expect(await processAll(world, ids)).toEqual([]);

      const docs = await outputIds(world, ids[0] ?? '', 7);
      const gens = await generations(world, await keyOf(world, ids[0] ?? ''));
      expect(gens.map((g) => [...g.members].sort())).toEqual(
        [docs.slice(0, 3), docs.slice(3, 6), docs.slice(6)].map((d) => [...d].sort()),
      );
      expect(gens.map((g) => g.batch.memberCount)).toEqual([3, 3, 1]);
      // No document is in two batches.
      const all = gens.flatMap((g) => g.members);
      expect(new Set(all).size).toBe(all.length);
    },
  );
});

describe('the cap in bytes', () => {
  it('CR-040 REQ-ENG-041 AC3 documents of one size give batches of two under a cap of 2.5 sizes', async () => {
    const size = await sizeOf(x12Order(po(1)));
    const maxBytes = Math.floor(size * 2.5);
    const world = await mergeWorld({ kind: 'per-run', maxBytes }, () => x12Orders(5));
    const { ids } = await receiveRun(world);
    expect(await processAll(world, ids)).toEqual([]);
    const mergeKey = await keyOf(world, ids[0] ?? '');
    const gens = await generations(world, mergeKey);
    expect(gens.map((g) => g.batch.memberCount)).toEqual([2, 2, 1]);
    expect(gens.map((g) => g.batch.bytes)).toEqual([2 * size, 2 * size, size]);
    expect(gens.every((g) => g.batch.bytes <= maxBytes)).toBe(true);

    const { handlers, delivered } = engine(world.deps);
    await pumpAll(world, handlers);
    const files = await deliveredFiles(world, delivered);
    expect(files.map((f) => orders(f.text).length).sort()).toEqual([1, 2, 2]);
    const envelope = ['ISA', 'GS', 'GE', 'IEA'];
    for (const { text } of files) {
      const segs = segments(text);
      // Each segment is followed by its terminator.
      const wrapper = segs
        .filter((s) => envelope.includes(s[0] ?? ''))
        .reduce((sum, s) => sum + s.join('*').length + 1, 0);
      expect(Buffer.byteLength(text) - wrapper).toBeLessThanOrEqual(maxBytes);
    }
  });

  it('CR-040 REQ-ENG-041 NFR-06 AC4 a document over maxBytes ends in FILE_TOO_LARGE and the others merge', async () => {
    const small = jsonOrder('PO-1');
    // The order number's longest form (35 characters).
    const big = jsonOrder(`PO-${'9'.repeat(32)}`);
    const maxBytes = (await sizeOf(big)) - 1;
    expect(await sizeOf(small)).toBeLessThan(maxBytes);
    const world = await mergeWorld({ kind: 'per-run', maxBytes }, () => [
      small,
      big,
      jsonOrder('PO-2'),
    ]);
    const { runId, ids } = await receiveRun(world);
    expect(await processAll(world, ids)).toEqual([]);
    const [first, second, third] = await outputIds(world, ids[0] ?? '', 3);
    const { tracking } = world.adapters;
    expect(await tracking.getArtifact(TENANT, second ?? '')).toMatchObject({
      status: 'error',
      error: { code: 'FILE_TOO_LARGE', details: { size: maxBytes + 1, maxBytes } },
    });
    const gens = await generations(world, await keyOf(world, ids[0] ?? ''));
    expect(gens.flatMap((g) => g.members).sort()).toEqual([first, third].sort());

    const { handlers, delivered } = engine(world.deps);
    await pumpAll(world, handlers);
    const files = await deliveredFiles(world, delivered);
    const parsed = files.flatMap(
      (f) => JSON.parse(f.text) as { header: { orderNumber: string } }[],
    );
    expect(parsed.map((o) => o.header.orderNumber).sort()).toEqual(['PO-1', 'PO-2']);
    expect(await tracking.getRun(TENANT, runId)).toMatchObject({ status: 'error' });
  });
});

describe('the join guard', () => {
  it('REQ-CON-004 CR-040 WP-325 AC4 a join given a document over maxBytes on an empty batch fails with INTERNAL and writes no batch', async () => {
    const policy = { kind: 'per-run', maxBytes: 100 } as const;
    const world = await mergeWorld(policy, () => []);
    const { runId } = await receiveRun(world);
    const merge = (documentId: string, size: number) => ({
      documentId,
      size,
      ref: { key: `t/${TENANT}/chunk`, offset: 0, length: size },
      leg: { id: 'out', channelId: 'c-out', mergePolicy: policy },
      file: { editype: 'x12' as const, test: false },
    });
    const small = merge(childId(runId, 'translated', 0), 50);
    const big = merge(childId(runId, 'translated', 1), 101);
    const input = {
      adapters: world.adapters,
      artifact: { tenantId: TENANT, runId },
      trace: { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' },
    } as unknown as Parameters<typeof commitMerges>[0];
    const failed = await commitMerges(input, [small, big]).catch((e: unknown) => e);
    expect(failed).toMatchObject({
      code: 'INTERNAL',
      details: { documentId: big.documentId, size: 101, maxBytes: 100 },
    });
    const mergeKey = mergeKeyOf({
      policy: 'per-run',
      legId: 'out',
      editype: 'x12',
      test: false,
      runId,
    });
    expect(await generations(world, mergeKey)).toEqual([]);
  });
});

describe('flushing a capped batch', () => {
  it('CR-040 REQ-ENG-040 WP-306c AC5 per-run: a capped batch reaches enveloped while its run is running', async () => {
    const world = await mergeWorld(
      { kind: 'per-run', maxDocuments: 3 },
      inTurn(x12Orders(4), x12Orders(1, 5)),
    );
    const { runId, ids } = await receiveRun(world, [ordersFile(), ordersFile(false, '2')]);
    const sent = recordingFlushes(world, runId);
    const { handlers, delivered } = engine(world.deps);
    const { tracking } = world.adapters;
    expect(await processAll(world, [ids[0] ?? ''])).toEqual([]);
    await pumpAll(world, handlers);

    const mergeKey = await keyOf(world, ids[0] ?? '');
    const [gen0, gen1] = await generations(world, mergeKey);
    const file0 = await tracking.getArtifact(
      TENANT,
      mergeFileIdOf(mergeKey, gen0?.batch.batchId ?? ''),
    );
    expect(file0).toMatchObject({ stage: 'enveloped', status: 'ok' });
    expect(await tracking.getRun(TENANT, runId)).toMatchObject({ status: 'running' });
    expect(gen0?.batch).toMatchObject({ status: 'flushed', memberCount: 3 });
    expect(gen1?.batch).toMatchObject({ status: 'open', memberCount: 1 });
    expect(delivered).toHaveLength(1);

    // The second file adds to the open batch, which the run's completion check flushes.
    expect(await processAll(world, [ids[1] ?? ''])).toEqual([]);
    await pumpAll(world, handlers);
    const file1 = mergeFileIdOf(mergeKey, gen1?.batch.batchId ?? '');
    const last = sent.filter((s) => s.job.artifactId === file1);
    expect(last.length).toBeGreaterThan(0);
    expect(last.every((s) => s.pending === 0)).toBe(true);
    const files = await deliveredFiles(world, delivered);
    expect(files.map((f) => orders(f.text).sort())).toEqual([
      [po(1), po(2), po(3)],
      [po(4), po(5)],
    ]);
    expect(await tracking.getRun(TENANT, runId)).toMatchObject({ status: 'ok' });
  });

  it('CR-040 REQ-ENG-040 AC6 window: a capped batch flushes before the window ends, the late window job changes nothing', async () => {
    const world = await mergeWorld(
      { kind: 'window', windowSeconds: 60, maxDocuments: 3 },
      inTurn(x12Orders(4), x12Orders(1, 5)),
    );
    const { handlers, delivered, flushes } = engine(world.deps);
    const first = await receiveRun(world);
    expect(await processAll(world, first.ids)).toEqual([]);
    await pumpAll(world, handlers);
    expect((await deliveredFiles(world, delivered)).map((f) => orders(f.text).sort())).toEqual([
      [po(1), po(2), po(3)],
    ]);

    await waitFor(world, handlers, 10, 10);
    const second = await receiveRun(world);
    expect(await processAll(world, second.ids)).toEqual([]);
    const mergeKey = await keyOf(world, first.ids[0] ?? '');
    const slot = Math.floor(world.adapters.clock.now().getTime() / 60_000);
    const gens = await generations(world, mergeKey, slot);
    expect(gens.map((g) => [g.batch.status, g.batch.memberCount])).toEqual([
      ['flushed', 3],
      ['open', 2],
    ]);
    await waitFor(world, handlers, 40, 10);
    expect(delivered).toHaveLength(1);
    await waitFor(world, handlers, 30, 10);

    const files = await deliveredFiles(world, delivered);
    expect(files.map((f) => orders(f.text).sort())).toEqual([
      [po(1), po(2), po(3)],
      [po(4), po(5)],
    ]);
    // Generation 0: its cap flush and its window job; generation 1: its window job.
    expect(flushes).toHaveLength(3);
    const file0 = mergeFileIdOf(mergeKey, gens[0]?.batch.batchId ?? '');
    const merged = (await events(world, file0)).filter((e) => e.code === MERGED_EVENT_CODE);
    expect(merged).toHaveLength(1);
    expect(world.adapters.queue.deadLetters('flush')).toEqual([]);
  });
});

describe('concurrency', () => {
  it('CR-040 Q-447 AC7 two parallel joins of one per-run key leave every document in one batch, each flushed once', async () => {
    const world = await mergeWorld(
      { kind: 'per-run', maxDocuments: 10 },
      inTurn(x12Orders(8), x12Orders(8, 9)),
    );
    const { runId, ids } = await receiveRun(world, [ordersFile(), ordersFile(false, '2')]);
    expect(await processAll(world, ids)).toEqual([]);
    const { handlers, delivered } = engine(world.deps);
    await pumpAll(world, handlers);

    const mergeKey = await keyOf(world, ids[0] ?? '');
    const gens = await generations(world, mergeKey);
    const all = gens.flatMap((g) => g.members);
    expect(all).toHaveLength(16);
    expect(new Set(all).size).toBe(16);
    expect(gens.every((g) => g.batch.memberCount <= 10 + 8)).toBe(true);
    expect(gens.every((g) => g.batch.status === 'flushed')).toBe(true);
    for (const { batch } of gens) {
      const file = mergeFileIdOf(mergeKey, batch.batchId);
      const merged = (await events(world, file)).filter((e) => e.code === MERGED_EVENT_CODE);
      expect(merged).toHaveLength(1);
    }
    const files = await deliveredFiles(world, delivered);
    expect(new Set(files.map((f) => f.artifact.id)).size).toBe(files.length);
    const found = files.flatMap((f) => orders(f.text));
    expect(found.sort()).toEqual(Array.from({ length: 16 }, (_, i) => po(i + 1)));
    expect(await world.adapters.tracking.getRun(TENANT, runId)).toMatchObject({ status: 'ok' });
  });

  it.each([
    [{ kind: 'none' }],
    [{ kind: 'per-run', maxDocuments: 4 }],
    [{ kind: 'window', windowSeconds: 60, maxDocuments: 4 }],
  ] as [MergePolicy][])(
    'CR-040 WP-306 AC7 %j stays correct with 12 parallel process jobs',
    async (policy) => {
      let n = 0;
      const world = await mergeWorld(policy, () => [x12Order(po(++n))]);
      const files = Array.from({ length: 12 }, (_, i) => ordersFile(false, String(i + 1)));
      const { ids } = await receiveRun(world, files);
      expect(await processAll(world, ids)).toEqual([]);
      const { handlers, delivered } = engine(world.deps);
      await waitFor(world, handlers, 90, 10);
      const out = await deliveredFiles(world, delivered);
      expect(new Set(out.map((f) => f.artifact.id)).size).toBe(out.length);
      const found = out.flatMap((f) => orders(f.text));
      expect(found.sort()).toEqual(Array.from({ length: 12 }, (_, i) => po(i + 1)));
      // Merged joins may overshoot the cap together (Q-447); every document is still sent once.
      if (policy.kind === 'none') expect(out).toHaveLength(12);
    },
  );
});

describe('write cost', () => {
  /** Write calls of one process job of 5 documents under `policy`, by port method. */
  async function writesOf(policy: MergePolicy): Promise<Record<string, number>> {
    const world = await mergeWorld(policy, () => x12Orders(5));
    const { ids } = await receiveRun(world);
    const counting = crashAfter(world, 'tracking.never', 1);
    await processAll(world, ids, counting.deps as EngineDeps);
    const reads = /\.(get|list|query|find|count|read|head)/;
    const counts: Record<string, number> = {};
    for (const call of counting.calls.filter((c) => !reads.test(c))) {
      counts[call] = (counts[call] ?? 0) + 1;
    }
    return counts;
  }

  it('CR-040 REQ-TRK-002 AC10 an extra generation adds its batch item, its file and its flush job', async () => {
    const one = await writesOf({ kind: 'per-run' });
    const two = await writesOf({ kind: 'per-run', maxDocuments: 3 });
    const extra: Record<string, number> = {};
    for (const call of new Set([...Object.keys(one), ...Object.keys(two)])) {
      const diff = (two[call] ?? 0) - (one[call] ?? 0);
      if (diff !== 0) extra[call] = diff;
    }
    expect(extra).toEqual({
      // The batch item, and the run index batch, which exists already and is only read.
      'tracking.openMergeBatch': 2,
      // The file, and the documents' links to it: one write of the file and one of the links.
      'tracking.writeChildGroups': 2,
      // The file's MERGE_BATCH event and its run index entry.
      'tracking.appendEvents': 1,
      'tracking.addMergeMember': 1,
      // Closed by the cap instead of by its flush, and its flush job.
      'tracking.closeMergeBatch': 1,
      'queue.send': 1,
    });
  });
});
