import { childId } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { nameId } from '../../src/envelope/merge.ts';
import {
  batchIdOf,
  createQueueHandler,
  createRunFunctions,
  flushRunBatches,
  flushStage,
  LEASE_SECONDS,
  MERGED_EVENT_CODE,
  mergeFileIdOf,
  mergeKeyOf,
  runIndexOf,
} from '../../src/index.ts';
import { checkRun } from '../../src/runs/complete.ts';
import {
  EDIFACT_SETTINGS,
  edifactOrder,
  ordersFile,
  profile,
  X12_SETTINGS,
  x12Order,
} from '../envelope/support.ts';
import { crashAfter, events, received, TENANT, type World } from '../framework/support.ts';
import { BUYER } from '../parse/support.ts';
import { jsonOrder } from '../translate/support.ts';
import {
  batchFileOf,
  batchOf,
  deliveredFiles,
  duplicatingFlushes,
  engine,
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

/** The order numbers in an X12 interchange, in file order. */
const orders = (text: string) => segments(text).flatMap((s) => (s[0] === 'ZHD' ? [s[1]] : []));

describe('merge keys and batch ids', () => {
  const parts = {
    policy: 'per-run',
    legId: 'out',
    toPartnerId: BUYER,
    editype: 'x12',
    messageType: 'DEMO_850',
    test: false,
    runId: 'run-1',
  } as const;

  it('REQ-CON-007 WP-306b ids are UUIDv5 in the Spur namespace, as child ids are', () => {
    const parent = '01900000-0000-7000-8000-0000000000aa';
    expect(nameId(`${parent}|enveloped|0`)).toBe(childId(parent, 'enveloped', 0));
    expect(mergeKeyOf(parts)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab]/);
  });

  it('WP-306b the merge key is deterministic and changes with each of its parts', () => {
    expect(mergeKeyOf(parts)).toBe(mergeKeyOf({ ...parts }));
    const others = [
      { legId: 'other' },
      { toPartnerId: 'p-2' },
      { toPartnerId: undefined },
      { editype: 'edifact' },
      { messageType: 'X' },
      { test: true },
      { runId: 'run-2' },
      { policy: 'window' as const },
    ].map((change) => mergeKeyOf({ ...parts, ...change }));
    expect(new Set([mergeKeyOf(parts), ...others]).size).toBe(others.length + 1);
  });

  it('WP-306b a window key leaves the run out, so two runs share a batch', () => {
    const window = { ...parts, policy: 'window' as const };
    expect(mergeKeyOf({ ...window, runId: 'a' })).toBe(mergeKeyOf({ ...window, runId: 'b' }));
  });

  it('WP-306b batch, file and run index ids are deterministic and distinct', () => {
    const key = mergeKeyOf(parts);
    const ids = [
      batchIdOf(key, 0, 0),
      batchIdOf(key, 0, 1),
      batchIdOf(key, 1, 0),
      mergeFileIdOf(key, batchIdOf(key, 0, 0)),
      runIndexOf('run-1').mergeKey,
      runIndexOf('run-1').batchId,
    ];
    expect(new Set(ids).size).toBe(ids.length);
    expect(batchIdOf(key, 0, 0)).toBe(batchIdOf(key, 0, 0));
  });
});

describe('per-run', () => {
  it('REQ-ENG-040 section 18 AC1 a run of 50 documents gives one interchange of 50, sent at zero pending', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, () =>
      Array.from({ length: 50 }, (_, i) => x12Order(`PO-${String(i).padStart(3, '0')}`)),
    );
    const { runId, ids } = await receiveRun(world);
    const { tracking, queue } = world.adapters;
    const pendingAtFlush: number[] = [];
    const send = queue.send.bind(queue);
    queue.send = async (name, jobs, opts) => {
      if (name === 'flush') {
        pendingAtFlush.push(
          (await tracking.getRunCounts(TENANT, runId, { snapshot: true })).pending,
        );
      }
      return send(name, jobs, opts);
    };
    const { handlers, delivered, flushes } = engine(world.deps);
    expect(await processAll(world, ids)).toEqual([]);
    await pumpAll(world, handlers);

    expect(pendingAtFlush).toEqual([0]);
    expect(flushes).toHaveLength(1);
    const [file, ...others] = await deliveredFiles(world, delivered);
    expect(others).toEqual([]);
    expect(file?.artifact).toMatchObject({
      kind: 'file',
      direction: 'out',
      stage: 'enveloped',
      status: 'queued',
      editype: 'x12',
      toPartnerId: BUYER,
      controlRef: '000000001',
    });
    const text = file?.text ?? '';
    const segs = segments(text);
    const tags = segs.map((s) => s[0]);
    expect(tags.filter((t) => t === 'ISA')).toHaveLength(1);
    expect(tags.filter((t) => t === 'GS')).toHaveLength(1);
    expect(tags.filter((t) => t === 'ST')).toHaveLength(50);
    expect(segs.find((s) => s[0] === 'GE')?.[1]).toBe('50');
    expect(segs.find((s) => s[0] === 'IEA')?.slice(1)).toEqual(['1', '000000001']);
    const st02 = segs.filter((s) => s[0] === 'ST').map((s) => s[2]);
    expect(st02).toEqual(Array.from({ length: 50 }, (_, i) => String(i + 1).padStart(4, '0')));
    const se02 = segs.filter((s) => s[0] === 'SE').map((s) => s[2]);
    expect(se02).toEqual(st02);
    expect(new Set(orders(text)).size).toBe(50);

    const docs = await outboundDocuments(world, ids[0] ?? '');
    expect(docs).toHaveLength(50);
    expect(docs.every((d) => d.status === 'ok')).toBe(true);
    const batchFile = await batchFileOf(world, docs[0]?.id ?? '');
    expect(batchFile).toMatchObject({ status: 'ok', stage: 'enveloped' });
    expect((await batchOf(world, batchFile)).batch).toMatchObject({
      status: 'flushed',
      memberCount: 50,
    });
    expect(await tracking.getRun(TENANT, runId)).toMatchObject({ status: 'ok' });
    expect(await tracking.getRunCounts(TENANT, runId)).toEqual({ pending: 0, ok: 52, error: 0 });
  });

  it('REQ-ENV-002 AC1 EDIFACT documents share one UNB with a UNH reference each', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, () => [
      edifactOrder(),
      edifactOrder(),
      edifactOrder(),
    ]);
    const { ids } = await receiveRun(world);
    const { handlers, delivered } = engine(world.deps);
    await processAll(world, ids);
    await pumpAll(world, handlers);
    const [file, ...others] = await deliveredFiles(world, delivered);
    expect(others).toEqual([]);
    const text = file?.text ?? '';
    expect(text.match(/UNB\+/g)).toHaveLength(1);
    expect([...text.matchAll(/UNH\+(\d+)\+/g)].map((m) => m[1])).toEqual(['1', '2', '3']);
    expect(text).toMatch(/UNZ\+3\+1'/);
    expect(file?.artifact.controlRef).toBe('1');
  });

  it('WP-306b Q-249 JSON documents become one JSON array', async () => {
    let n = 0;
    const world = await mergeWorld({ kind: 'per-run' }, () => [jsonOrder(`PO-${++n}`)]);
    const { ids } = await receiveRun(world, [ordersFile(), ordersFile(false, '2')]);
    const { handlers, delivered } = engine(world.deps);
    expect(await processAll(world, ids)).toEqual([]);
    await pumpAll(world, handlers);
    const [file, ...others] = await deliveredFiles(world, delivered);
    expect(others).toEqual([]);
    const parsed = JSON.parse(file?.text ?? '') as { header: { orderNumber: string } }[];
    expect(parsed.map((o) => o.header.orderNumber).sort()).toEqual(['PO-1', 'PO-2']);
    expect(file?.artifact.controlRef).toBeUndefined();
  });

  it('WP-306b the run hook is safe to repeat: a second flush job is dropped', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, numbered());
    const { runId, ids } = await receiveRun(world);
    const { handlers, delivered, flushes } = engine(world.deps);
    await processAll(world, ids);
    const run = await world.adapters.tracking.getRun(TENANT, runId);
    // The completion check ran once already; another worker repeats the hook before it completes.
    await flushRunBatches(world.adapters, run ?? { tenantId: TENANT, id: runId });
    await pumpAll(world, handlers);
    expect(flushes).toHaveLength(2);
    expect(delivered).toHaveLength(1);
    await checkRun(world.deps, TENANT, runId);
    await pumpAll(world, handlers);
    expect(flushes).toHaveLength(2);
  });
});

describe('window', () => {
  it('REQ-ENG-040 section 18 AC2 a 60 s window collects two runs into one file when its message arrives', async () => {
    const world = await mergeWorld({ kind: 'window', windowSeconds: 60 }, numbered());
    const { handlers, delivered, flushes } = engine(world.deps);
    const first = await receiveRun(world);
    await processAll(world, first.ids);
    await waitFor(world, handlers, 30);
    const second = await receiveRun(world);
    await processAll(world, second.ids);
    await waitFor(world, handlers, 20, 10);
    expect(delivered).toEqual([]);
    await waitFor(world, handlers, 20, 10);

    const [file, ...others] = await deliveredFiles(world, delivered);
    expect(others).toEqual([]);
    expect(orders(file?.text ?? '').sort()).toEqual(['PO-001', 'PO-002']);
    expect(flushes).toHaveLength(1);
    const { tracking } = world.adapters;
    // Both runs completed without waiting for the merged file (CR-031 open point 3).
    for (const { runId } of [first, second]) {
      expect(await tracking.getRun(TENANT, runId)).toMatchObject({ status: 'ok' });
    }
  });

  it('REQ-ENG-040 AC2 a window over 900 s is waited for through re-delays', async () => {
    const world = await mergeWorld({ kind: 'window', windowSeconds: 2000 }, numbered());
    const { handlers, delivered, flushes } = engine(world.deps);
    const { ids } = await receiveRun(world);
    await processAll(world, ids);
    await waitFor(world, handlers, 1990, 10);
    expect(delivered).toEqual([]);
    // Delayed at 0 s by 900 s, then again at 900 s and at 1800 s by the 200 s left.
    expect(flushes).toHaveLength(2);
    await waitFor(world, handlers, 20, 10);
    expect(flushes).toHaveLength(3);
    expect(await deliveredFiles(world, delivered)).toHaveLength(1);
  });
});

describe('concurrency', () => {
  it('section 20 section 18 AC3 20 parallel envelope steps and duplicated flushes give each member once', async () => {
    const world = await mergeWorld({ kind: 'window', windowSeconds: 60 }, numbered());
    const faulty = duplicatingFlushes(world);
    const { handlers, delivered } = engine(faulty.deps);
    const runs = await Promise.all(Array.from({ length: 20 }, () => receiveRun(world)));
    expect(
      await processAll(
        world,
        runs.flatMap((r) => r.ids),
        faulty.deps,
      ),
    ).toEqual([]);
    await waitFor(world, handlers, 120, 10);

    expect(faulty.sent()).toBeGreaterThanOrEqual(1);
    const files = await deliveredFiles(world, delivered);
    expect(files).toHaveLength(1);
    const found = orders(files[0]?.text ?? '');
    expect(found).toHaveLength(20);
    expect(new Set(found).size).toBe(20);
    const docs = await outboundDocuments(world, runs[0]?.ids[0] ?? '');
    const { batch } = await batchOf(world, await batchFileOf(world, docs[0]?.id ?? ''));
    expect(batch).toMatchObject({ status: 'flushed', memberCount: 20 });
  });

  it('section 20 AC3 20 parallel files of one per-run run, with duplicated flushes, give one file', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, numbered());
    const faulty = duplicatingFlushes(world);
    const { handlers, delivered } = engine(faulty.deps);
    const files = Array.from({ length: 20 }, (_, i) => ordersFile(false, String(i + 1)));
    const { runId, ids } = await receiveRun(world, files);
    expect(await processAll(world, ids, faulty.deps)).toEqual([]);
    await pumpAll(world, handlers);
    const out = await deliveredFiles(world, delivered);
    expect(out).toHaveLength(1);
    expect(new Set(orders(out[0]?.text ?? '')).size).toBe(20);
    expect(orders(out[0]?.text ?? '')).toHaveLength(20);
    expect(await world.adapters.tracking.getRun(TENANT, runId)).toMatchObject({ status: 'ok' });
  });

  it('REQ-TRK-003 AC6 run counts stay exact under 16 parallel updaters', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, numbered());
    const files = Array.from({ length: 16 }, (_, i) => ordersFile(false, String(i + 1)));
    const { runId, ids } = await receiveRun(world, files);
    const { handlers, delivered } = engine(world.deps);
    expect(await processAll(world, ids)).toEqual([]);
    await pumpAll(world, handlers);
    const { tracking } = world.adapters;
    // Per file: the file, its parsed document and the translated one. Batch files are not counted.
    const exact = { pending: 0, ok: 48, error: 0 };
    expect(await tracking.getRunCounts(TENANT, runId)).toEqual(exact);
    expect(await tracking.getRunCounts(TENANT, runId, { snapshot: true })).toEqual(exact);
    expect(await tracking.getRun(TENANT, runId)).toMatchObject({ status: 'ok' });
    expect(orders((await deliveredFiles(world, delivered))[0]?.text ?? '')).toHaveLength(16);
  });
});

describe('crash and late members', () => {
  /** Takes the flush jobs that are due, without running them. */
  async function takeFlushes(world: World) {
    const { handlers } = engine(world.deps);
    const jobs: unknown[] = [];
    await pumpAll(world, {
      ...handlers,
      flush: async (batch) => {
        jobs.push(...batch.map((m) => m.job));
        return [];
      },
    });
    return jobs;
  }

  it.each([
    ['tracking.closeMergeBatch', 1],
    ['tracking.allocateCounterRange', 2],
    ['tracking.closeMergeBatch', 2],
    ['blobs.put', 1],
    ['tracking.writeChildGroups', 1],
  ] as const)(
    'REQ-ENG-005 REQ-ENV-003 AC4 a flush that dies after %s #%i runs again to one file with the same numbers',
    async (step, nth) => {
      const world = await mergeWorld({ kind: 'per-run' }, () => [x12Order('A'), x12Order('B')]);
      const { ids } = await receiveRun(world);
      await processAll(world, ids);
      const [job, ...more] = await takeFlushes(world);
      expect(more).toEqual([]);

      const crashed = crashAfter(world, step, nth);
      await createQueueHandler('flush', [flushStage], crashed.deps)([received(job)]);
      expect(crashed.calls).toContain(step);
      // The stuck-lease sweep (WP-311): the lease expires, the file is queued again with its job.
      world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
      const { tracking } = world.adapters;
      const fileId = (job as { artifactId: string }).artifactId;
      const leased = await tracking.getArtifact(TENANT, fileId);
      expect(leased?.status).toBe('processing');
      await tracking.transitionStatus(TENANT, fileId, {
        from: 'processing',
        to: 'queued',
        expectVersion: leased?.version ?? 0,
      });
      const { handlers, delivered } = engine(world.deps);
      expect(await createQueueHandler('flush', [flushStage], world.deps)([received(job)])).toEqual(
        [],
      );
      await pumpAll(world, handlers);

      const files = await deliveredFiles(world, delivered);
      expect(new Set(files.map((f) => f.artifact.id)).size).toBe(1);
      const text = files[0]?.text ?? '';
      expect(segments(text).find((s) => s[0] === 'ISA')?.[13]).toBe('000000001');
      expect(
        segments(text)
          .filter((s) => s[0] === 'ST')
          .map((s) => s[2]),
      ).toEqual(['0001', '0002']);
      expect(orders(text)).toHaveLength(2);
      for (const [level, value] of [
        ['isa', 1n],
        ['gs', 1n],
        ['st', 2n],
      ] as const) {
        expect(await tracking.getCounter(TENANT, `ctl:x12:${level}:${BUYER}`)).toBe(value);
      }
      const merged = (await events(world, fileId)).filter((e) => e.code === MERGED_EVENT_CODE);
      expect(merged).toHaveLength(1);
    },
  );

  it('section 7 AC5 a member added after its batch moved to flushing goes to a new open batch', async () => {
    const world = await mergeWorld({ kind: 'window', windowSeconds: 60 }, numbered());
    const { tracking } = world.adapters;
    const first = await receiveRun(world);
    await processAll(world, first.ids);
    const [doc1] = await outboundDocuments(world, first.ids[0] ?? '');
    const file1 = await batchFileOf(world, doc1?.id ?? '');
    const ref1 = await batchOf(world, file1);
    // A flush has started on the batch.
    await tracking.closeMergeBatch(TENANT, ref1.mergeKey, ref1.batchId, 'flushing');

    const second = await receiveRun(world);
    expect(await processAll(world, second.ids)).toEqual([]);
    const [doc2] = await outboundDocuments(world, second.ids[0] ?? '');
    const file2 = await batchFileOf(world, doc2?.id ?? '');
    const ref2 = await batchOf(world, file2);
    expect(ref2.mergeKey).toBe(ref1.mergeKey);
    expect(ref2.batchId).not.toBe(ref1.batchId);
    expect(ref2.batch).toMatchObject({ status: 'open', memberCount: 1 });
    expect(ref1.batchId).toBe(
      batchIdOf(ref1.mergeKey, Math.floor(Date.parse('2026-12-23T10:00:00Z') / 60_000), 0),
    );
    expect(ref2.batchId).toBe(
      batchIdOf(ref1.mergeKey, Math.floor(Date.parse('2026-12-23T10:00:00Z') / 60_000), 1),
    );

    const { handlers, delivered } = engine(world.deps);
    await waitFor(world, handlers, 120, 10);
    const files = await deliveredFiles(world, delivered);
    expect(files.map((f) => orders(f.text)).sort()).toEqual([['PO-001'], ['PO-002']]);
  });

  /** The stuck-lease sweep (WP-311) for one file: its lease has expired and it is queued again. */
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

  // The third child write is the document's link to the batch file: it dies linked but not a member.
  it.each([
    ['tracking.addMergeMember', 1, 1],
    ['tracking.writeChildGroups', 3, 0],
  ] as const)(
    'REQ-ENG-005 WP-306b a window envelope job that dies after %s #%i and runs again after its batch flushed sends the document once',
    async (step, nth, early) => {
      const world = await mergeWorld({ kind: 'window', windowSeconds: 60 }, () => [
        x12Order('PO-001'),
      ]);
      const { handlers, delivered } = engine(world.deps);
      const { ids } = await receiveRun(world);
      const crashed = crashAfter(world, step, nth);
      await processAll(world, ids, crashed.deps);
      expect(crashed.calls.filter((c) => c === step)).toHaveLength(nth);
      // The window's flush runs before the sweep requeues the job.
      await waitFor(world, handlers, 90, 10);
      expect(delivered).toHaveLength(early);

      world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
      for (const id of ids) await requeue(world, id);
      expect(await processAll(world, ids)).toEqual([]);
      await waitFor(world, handlers, 120, 10);

      const files = await deliveredFiles(world, delivered);
      expect(files.flatMap((f) => orders(f.text))).toEqual(['PO-001']);
      const [doc] = await outboundDocuments(world, ids[0] ?? '');
      expect(doc).toMatchObject({ status: 'ok' });
      expect(world.adapters.queue.deadLetters('flush')).toEqual([]);
    },
  );

  it('REQ-ENG-005 WP-306b a per-run document merged before its file failed is not merged again by the retry', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, () => [x12Order('PO-001')]);
    const { handlers, delivered } = engine(world.deps);
    const { ids } = await receiveRun(world);
    // The first add is the batch file's run index entry, the second the document.
    const crashed = crashAfter(world, 'tracking.addMergeMember', 2);
    await processAll(world, ids, crashed.deps);
    expect(crashed.calls).toContain('tracking.addMergeMember');
    // The job failed for good: the file is in error and an operator retries it in a new run.
    const { tracking } = world.adapters;
    const [id] = ids as [string];
    const leased = await tracking.getArtifact(TENANT, id);
    await tracking.transitionStatus(TENANT, id, {
      from: 'processing',
      to: 'error',
      expectVersion: leased?.version ?? 0,
    });
    const retried = await createRunFunctions(world.deps).retryArtifacts(TENANT, ids, 'user-1');
    expect(retried.problems).toEqual([]);
    await pumpAll(world, handlers);
    await waitFor(world, handlers, 60, 10);

    // The documents stay in the first run, which completes when its counts reach zero.
    const [doc] = await outboundDocuments(world, id);
    expect(doc).toMatchObject({ status: 'ok' });
    await checkRun(world.deps, TENANT, doc?.runId ?? '');
    await pumpAll(world, handlers);
    const files = await deliveredFiles(world, delivered);
    expect(files.flatMap((f) => orders(f.text))).toEqual(['PO-001']);
  });

  it('WP-306b a document of an editype without a form for several documents is refused', async () => {
    const xml = {
      editype: 'xml',
      messageType: 'acme_order_v1',
      tree: { rec: 'x', f: {} },
    } as const;
    const world = await mergeWorld({ kind: 'per-run' }, () => [xml]);
    const { ids } = await receiveRun(world);
    await processAll(world, ids);
    const docs = await outboundDocuments(world, ids[0] ?? '');
    expect(docs).toMatchObject([
      {
        status: 'error',
        stage: 'translated',
        error: { code: 'CONFIG_INVALID', details: { editype: 'xml' } },
      },
    ]);
    expect(world.adapters.queue.deadLetters('flush')).toEqual([]);
  });
});

describe('envelope settings in a merged file (Q-274 points 2 and 3)', () => {
  /** The single file a per-run run of the mapping's `outputs()` is merged into. */
  async function merged(world: World): Promise<{ text: string; inboundId: string }> {
    const { ids } = await receiveRun(world);
    const { handlers, delivered } = engine(world.deps);
    expect(await processAll(world, ids)).toEqual([]);
    await pumpAll(world, handlers);
    const [file, ...others] = await deliveredFiles(world, delivered);
    expect(others).toEqual([]);
    return { text: file?.text ?? '', inboundId: ids[0] ?? '' };
  }
  const mergedText = async (world: World) => (await merged(world)).text;

  it('REQ-ENV-003 WP-306b Q-274 AC5 ST02 wraps at the profile limit in a merged X12 file', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, () => [x12Order('A'), x12Order('B')], [
      profile('p-x12', { ...X12_SETTINGS, controlNumberLimits: { st: 9999 } }),
    ]);
    await world.adapters.tracking.resetCounter(TENANT, `ctl:x12:st:${BUYER}`, 9998n);
    const segs = segments(await mergedText(world));
    expect(segs.filter((s) => s[0] === 'ST').map((s) => s[2])).toEqual(['9999', '0001']);
    expect(segs.filter((s) => s[0] === 'SE').map((s) => s[2])).toEqual(['9999', '0001']);
    expect(segs.find((s) => s[0] === 'ISA')?.[13]).toBe('000000001');
    expect(await world.adapters.tracking.getCounter(TENANT, `ctl:x12:st:${BUYER}`)).toBe(10000n);
  });

  it('REQ-ENV-003 WP-306b Q-274 AC5 UNH 0062 wraps at the profile limit in a merged EDIFACT file', async () => {
    const world = await mergeWorld(
      { kind: 'per-run' },
      () => [edifactOrder(), edifactOrder(), edifactOrder()],
      [profile('p-edifact', { ...EDIFACT_SETTINGS, controlNumberLimits: { unh: 999999 } })],
    );
    await world.adapters.tracking.resetCounter(TENANT, `ctl:edifact:unh:${BUYER}`, 999998n);
    const text = await mergedText(world);
    expect([...text.matchAll(/UNH\+(\d+)\+/g)].map((m) => m[1])).toEqual(['999999', '1', '2']);
    expect([...text.matchAll(/UNT\+\d+\+(\d+)'/g)].map((m) => m[1])).toEqual(['999999', '1', '2']);
    expect(text).toMatch(/UNZ\+3\+1'/);
  });

  it('WP-909a AC4 REQ-ENV-001 Q-1181 ZZ1 and 850 documents get a ZZ and a PO group', async () => {
    const world = await mergeWorld(
      { kind: 'per-run' },
      () => [x12Order('A', 'ZZ1'), x12Order('B', '850'), x12Order('C', 'ZZ1')],
      [profile('p-x12', { ...X12_SETTINGS, functionalIds: { ZZ1: 'ZZ' } })],
    );
    const { text } = await merged(world);
    const segs = segments(text);
    const groups = segs.filter((s) => s[0] === 'GS').map((s) => s[1]);
    expect([...groups].sort()).toEqual(['PO', 'ZZ']);
    const counts = Object.fromEntries(
      segs.filter((s) => s[0] === 'GE').map((s, i) => [groups[i], s[1]]),
    );
    expect(counts).toEqual({ ZZ: '2', PO: '1' });
    // Each group holds only its own sets.
    let current = '';
    for (const s of segs) {
      if (s[0] === 'GS') current = s[1] ?? '';
      if (s[0] === 'ST') expect(s[1]).toBe(current === 'ZZ' ? 'ZZ1' : '850');
    }
  });

  it('REQ-ENV-001 WP-306b Q-274 AC7 855 and 850 documents get a PR and a PO group in order of first use', async () => {
    const world = await mergeWorld(
      { kind: 'per-run' },
      () => [x12Order('A', '855'), x12Order('B', '850'), x12Order('C', '855')],
      [profile('p-x12', { ...X12_SETTINGS, functionalIds: { '855': 'PR' } })],
    );
    const { text, inboundId } = await merged(world);
    // The flush takes members by document id; output i of the mapping is `translated` child i.
    const docs = await outboundDocuments(world, inboundId);
    const outputs = ['A', 'B', 'C'];
    const byId = docs
      .map((d) => {
        const index = [0, 1, 2].find(
          (i) => childId(d.parentIds[0] ?? '', 'translated', i) === d.id,
        );
        return { id: d.id, order: outputs[index ?? -1] };
      })
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((d) => d.order);
    expect([...byId].sort()).toEqual(outputs);
    const idOf = (order: string | undefined) => (order === 'B' ? 'PO' : 'PR');
    const firstUse = [...new Set(byId.map(idOf))];
    const segs = segments(text);
    expect(segs.filter((s) => s[0] === 'GS').map((s) => [s[1], s[6]])).toEqual([
      [firstUse[0], '1'],
      [firstUse[1], '2'],
    ]);
    const counts = { PR: '2', PO: '1' } as Record<string, string>;
    expect(segs.filter((s) => s[0] === 'GE').map((s) => s[1])).toEqual(
      firstUse.map((id) => counts[id]),
    );
    const sets = segs.filter((s) => s[0] === 'ST').map((s) => s[1]);
    expect(sets).toEqual(firstUse.flatMap((id) => (id === 'PR' ? ['855', '855'] : ['850'])));
    // Each group keeps its members in document id order.
    expect(orders(text)).toEqual(firstUse.flatMap((id) => byId.filter((o) => idOf(o) === id)));
  });
});
