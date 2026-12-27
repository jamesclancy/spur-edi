// WP-306f: the flush takes control numbers as ranges, one per level and key (CR-040 section 2), and
// refuses a merged file above the configured file cap (NFR-06, Q-447).
import { describe, expect, it } from 'vitest';
import {
  createEngineHandlers,
  createFlushStage,
  createQueueHandler,
  type EngineDeps,
  flushStage,
  LEASE_SECONDS,
  MERGED_EVENT_CODE,
} from '../../src/index.ts';
import {
  EDIFACT_SETTINGS,
  edifactOrder,
  profile,
  X12_SETTINGS,
  x12Order,
} from '../envelope/support.ts';
import { events, received, TENANT, type World } from '../framework/support.ts';
import { BUYER } from '../parse/support.ts';
import {
  batchFileOf,
  batchOf,
  deliveredFiles,
  engine,
  mergeWorld,
  outboundDocuments,
  processAll,
  pumpAll,
  receiveRun,
  segments,
} from './support.ts';

const po = (n: number) => `PO-${String(n).padStart(5, '0')}`;
const elements = (text: string, tag: string, at: number) =>
  segments(text).flatMap((s) => (s[0] === tag ? [s[at]] : []));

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

/** Deps whose tracking store records each counter call with its key and count. */
function counterMeter(deps: EngineDeps) {
  const calls: { method: string; key: string; callIndex: number; count?: number }[] = [];
  const tracking = new Proxy(deps.adapters.tracking, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name);
      if (typeof member !== 'function') return member;
      if (name !== 'allocateCounter' && name !== 'allocateCounterRange') return member.bind(target);
      return (...args: unknown[]) => {
        const [, key, owner, count] = args as [string, string, { callIndex: number }, number?];
        calls.push({
          method: name,
          key,
          callIndex: owner.callIndex,
          ...(count === undefined ? {} : { count }),
        });
        return member.apply(target, args);
      };
    },
  });
  return { deps: { ...deps, adapters: { ...deps.adapters, tracking } }, calls };
}

/** Processes one run of the mapping's outputs and returns its single flush job, not yet run. */
async function oneFlushJob(world: World) {
  const { ids } = await receiveRun(world);
  expect(await processAll(world, ids)).toEqual([]);
  // A file of several chunks sends the batch's flush job once per chunk; they name one file.
  const jobs = await takeFlushes(world);
  const [job] = jobs;
  const fileOf = (j: unknown) => (j as { artifactId: string }).artifactId;
  expect(new Set(jobs.map(fileOf))).toEqual(new Set([fileOf(job)]));
  return { job, inboundId: ids[0] ?? '' };
}

/** Runs the flush job with `deps`, then every job after it; returns the delivered files. */
async function flushAndDeliver(world: World, job: unknown, deps: EngineDeps = world.deps) {
  expect(await createQueueHandler('flush', [flushStage], deps)([received(job)])).toEqual([]);
  const { handlers, delivered } = engine(world.deps);
  await pumpAll(world, handlers);
  return deliveredFiles(world, delivered);
}

describe('counter ranges (CR-040 section 2)', () => {
  it('CR-040 REQ-CNT-001 AC1 a 5,000-document X12 flush makes three counter calls', async () => {
    const outputs = Array.from({ length: 5000 }, (_, i) => x12Order(po(i + 1)));
    const world = await mergeWorld({ kind: 'per-run' }, () => outputs);
    await world.adapters.tracking.resetCounter(TENANT, `ctl:x12:st:${BUYER}`, 41n);
    const { job } = await oneFlushJob(world);

    const meter = counterMeter(world.deps);
    const [file, ...others] = await flushAndDeliver(world, job, meter.deps);
    expect(others).toEqual([]);
    expect(meter.calls).toEqual([
      { method: 'allocateCounterRange', key: `ctl:x12:isa:${BUYER}`, callIndex: 0, count: 1 },
      { method: 'allocateCounterRange', key: `ctl:x12:gs:${BUYER}`, callIndex: 0, count: 1 },
      { method: 'allocateCounterRange', key: `ctl:x12:st:${BUYER}`, callIndex: 0, count: 5000 },
    ]);
    const text = file?.text ?? '';
    const expected = Array.from({ length: 5000 }, (_, i) => String(42 + i).padStart(4, '0'));
    expect(elements(text, 'ST', 2)).toEqual(expected);
    expect(elements(text, 'SE', 2)).toEqual(expected);
    expect(elements(text, 'GS', 6)).toEqual(['1']);
    expect(elements(text, 'ISA', 13)).toEqual(['000000001']);
    expect(await world.adapters.tracking.getCounter(TENANT, `ctl:x12:st:${BUYER}`)).toBe(5041n);
  }, 120_000);

  it('CR-040 REQ-CNT-001 AC2 a 5,000-message EDIFACT flush makes two counter calls', async () => {
    const outputs = Array.from({ length: 5000 }, () => edifactOrder());
    const world = await mergeWorld({ kind: 'per-run' }, () => outputs, [
      profile('p-edifact', EDIFACT_SETTINGS),
    ]);
    const { job } = await oneFlushJob(world);

    const meter = counterMeter(world.deps);
    const [file] = await flushAndDeliver(world, job, meter.deps);
    expect(meter.calls).toEqual([
      { method: 'allocateCounterRange', key: `ctl:edifact:unb:${BUYER}`, callIndex: 0, count: 1 },
      {
        method: 'allocateCounterRange',
        key: `ctl:edifact:unh:${BUYER}`,
        callIndex: 0,
        count: 5000,
      },
    ]);
    const text = file?.text ?? '';
    const expected = Array.from({ length: 5000 }, (_, i) => String(i + 1));
    expect([...text.matchAll(/UNH\+(\d+)\+/g)].map((m) => m[1])).toEqual(expected);
    expect([...text.matchAll(/UNT\+\d+\+(\d+)'/g)].map((m) => m[1])).toEqual(expected);
    expect(text).toMatch(/UNZ\+5000\+1'/);
  }, 120_000);

  it('CR-040 REQ-ENV-003 Q-274 AC3 two functional ids get one gs range of 2 and one st range of all', async () => {
    const world = await mergeWorld(
      { kind: 'per-run' },
      () => [
        x12Order('A', '855'),
        x12Order('B', '850'),
        x12Order('C', '855'),
        x12Order('D', '850'),
      ],
      [profile('p-x12', { ...X12_SETTINGS, functionalIds: { '855': 'PR' } })],
    );
    await world.adapters.tracking.resetCounter(TENANT, `ctl:x12:gs:${BUYER}`, 6n);
    const { job } = await oneFlushJob(world);

    const meter = counterMeter(world.deps);
    const [file] = await flushAndDeliver(world, job, meter.deps);
    expect(meter.calls.map(({ key, count }) => [key, count])).toEqual([
      [`ctl:x12:isa:${BUYER}`, 1],
      [`ctl:x12:gs:${BUYER}`, 2],
      [`ctl:x12:st:${BUYER}`, 4],
    ]);
    const text = file?.text ?? '';
    const segs = segments(text);
    // Groups in order of first use, numbered from the range's first value; ST02 runs on across
    // groups in file order, as the single allocations did.
    const groups = segs.filter((s) => s[0] === 'GS').map((s) => [s[1], s[6]]);
    expect(groups.map((g) => g[1])).toEqual(['7', '8']);
    expect(new Set(groups.map((g) => g[0]))).toEqual(new Set(['PR', 'PO']));
    expect(elements(text, 'GE', 2)).toEqual(['7', '8']);
    expect(elements(text, 'GE', 1)).toEqual(['2', '2']);
    expect(elements(text, 'ST', 2)).toEqual(['0001', '0002', '0003', '0004']);
    const sets = elements(text, 'ST', 1);
    const first = groups[0]?.[0] === 'PR' ? '855' : '850';
    const second = first === '855' ? '850' : '855';
    expect(sets).toEqual([first, first, second, second]);
  });

  it('CR-040 Q-274 Q-335 AC4 a range that crosses the ST limit wraps as single allocations did', async () => {
    const world = await mergeWorld(
      { kind: 'per-run' },
      () => [x12Order('A'), x12Order('B'), x12Order('C')],
      [profile('p-x12', { ...X12_SETTINGS, controlNumberLimits: { st: 9999, gs: 2 } })],
    );
    const { tracking } = world.adapters;
    await tracking.resetCounter(TENANT, `ctl:x12:st:${BUYER}`, 9997n);
    await tracking.resetCounter(TENANT, `ctl:x12:gs:${BUYER}`, 1n);
    const { job } = await oneFlushJob(world);
    const [file] = await flushAndDeliver(world, job);
    const text = file?.text ?? '';
    expect(elements(text, 'ST', 2)).toEqual(['9998', '9999', '0001']);
    expect(elements(text, 'GS', 6)).toEqual(['2']);
    expect(await tracking.getCounter(TENANT, `ctl:x12:st:${BUYER}`)).toBe(10000n);
  });

  it('CR-040 REQ-ENG-005 Q-272 AC5 a flush re-run after a crash between counter calls and write gets the same bytes', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, () => [
      x12Order('A'),
      x12Order('B'),
      x12Order('C'),
    ]);
    const { job } = await oneFlushJob(world);
    const fileId = (job as { artifactId: string }).artifactId;
    const { tracking } = world.adapters;

    // The first run takes its ranges and dies before anything is written.
    const meter = counterMeter(world.deps);
    let ranges = 0;
    const dying = new Proxy(meter.deps.adapters.tracking, {
      get(target, name) {
        const member: unknown = Reflect.get(target, name);
        if (typeof member !== 'function') return member;
        return async (...args: unknown[]) => {
          if (ranges === 3) throw new Error('the process is dead');
          const result: unknown = await member.apply(target, args);
          if (name === 'allocateCounterRange') ranges++;
          return result;
        };
      },
    });
    await createQueueHandler('flush', [flushStage], {
      ...meter.deps,
      adapters: { ...meter.deps.adapters, tracking: dying },
    })([received(job)]);
    expect(meter.calls).toHaveLength(3);
    const after = {
      isa: await tracking.getCounter(TENANT, `ctl:x12:isa:${BUYER}`),
      gs: await tracking.getCounter(TENANT, `ctl:x12:gs:${BUYER}`),
      st: await tracking.getCounter(TENANT, `ctl:x12:st:${BUYER}`),
    };
    expect(after).toEqual({ isa: 1n, gs: 1n, st: 3n });

    // The stuck-lease sweep (WP-311) queues the file again; the re-run reads the same ranges.
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    const leased = await tracking.getArtifact(TENANT, fileId);
    await tracking.transitionStatus(TENANT, fileId, {
      from: 'processing',
      to: 'queued',
      expectVersion: leased?.version ?? 0,
    });
    const [file, ...others] = await flushAndDeliver(world, job);
    expect(others).toEqual([]);
    for (const [level, value] of Object.entries(after)) {
      expect(await tracking.getCounter(TENANT, `ctl:x12:${level}:${BUYER}`)).toBe(value);
    }
    const text = file?.text ?? '';
    expect(elements(text, 'ST', 2)).toEqual(['0001', '0002', '0003']);

    expect(elements(text, 'GS', 6)).toEqual(['1']);
    expect(elements(text, 'ISA', 13)).toEqual(['000000001']);
  });

  it('CR-040 REQ-ENG-005 Q-272 AC5 a flush re-run after the file was stored writes the same bytes', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, () => [x12Order('A'), x12Order('B')]);
    const { job } = await oneFlushJob(world);
    const fileId = (job as { artifactId: string }).artifactId;
    const { tracking } = world.adapters;
    const bodies: string[] = [];
    let dead = false;
    const blobs = new Proxy(world.adapters.blobs, {
      get(target, name) {
        const member: unknown = Reflect.get(target, name);
        if (typeof member !== 'function') return member;
        return async (...args: unknown[]) => {
          if (dead) throw new Error('the process is dead');
          const result: unknown = await member.apply(target, args);
          if (name === 'put') {
            bodies.push(Buffer.from(args[1] as Uint8Array).toString());
            dead = true;
            throw new Error('crash after blobs.put');
          }
          return result;
        };
      },
    });
    const deadTracking = new Proxy(tracking, {
      get(target, name) {
        const member: unknown = Reflect.get(target, name);
        if (typeof member !== 'function') return member;
        return async (...args: unknown[]) => {
          if (dead) throw new Error('the process is dead');
          return member.apply(target, args);
        };
      },
    });
    const adapters = { ...world.deps.adapters, blobs, tracking: deadTracking };
    await createQueueHandler('flush', [flushStage], { ...world.deps, adapters })([received(job)]);
    expect(bodies).toHaveLength(1);

    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    const leased = await tracking.getArtifact(TENANT, fileId);
    await tracking.transitionStatus(TENANT, fileId, {
      from: 'processing',
      to: 'queued',
      expectVersion: leased?.version ?? 0,
    });
    const [file, ...others] = await flushAndDeliver(world, job);
    expect(others).toEqual([]);
    expect(file?.text).toBe(bodies[0]);
    expect(await tracking.getCounter(TENANT, `ctl:x12:st:${BUYER}`)).toBe(2n);
  });

  it('CR-040 REQ-ENG-005 AC5 a range repeated with another count for the same file is CONFLICT', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, () => [x12Order('A'), x12Order('B')]);
    const { job } = await oneFlushJob(world);
    const [file] = await flushAndDeliver(world, job);
    const outputId = file?.artifact.id ?? '';
    const { tracking } = world.adapters;
    const owner = { artifactId: outputId, callIndex: 0 };
    // The flush's own range is read back unchanged...
    expect(await tracking.allocateCounterRange(TENANT, `ctl:x12:st:${BUYER}`, owner, 2)).toBe(1n);
    // ...and a closed batch never asks for another count, which the store would refuse.
    await expect(
      tracking.allocateCounterRange(TENANT, `ctl:x12:st:${BUYER}`, owner, 3),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await tracking.getCounter(TENANT, `ctl:x12:st:${BUYER}`)).toBe(2n);
  });
});

describe('the file cap at the flush (NFR-06, Q-447)', () => {
  it('CR-040 NFR-06 Q-447 AC6 a merged file above the cap ends in FILE_TOO_LARGE, nothing stored or sent', async () => {
    const world = await mergeWorld({ kind: 'per-run' }, () => [
      x12Order('A'),
      x12Order('B'),
      x12Order('C'),
    ]);
    const { job, inboundId } = await oneFlushJob(world);
    const fileId = (job as { artifactId: string }).artifactId;
    const stored: string[] = [];
    const blobs = new Proxy(world.adapters.blobs, {
      get(target, name) {
        const member: unknown = Reflect.get(target, name);
        if (typeof member !== 'function') return member;
        return (...args: unknown[]) => {
          if (name === 'put') stored.push(String(args[0]));
          return member.apply(target, args);
        };
      },
    });
    const deps = { ...world.deps, adapters: { ...world.deps.adapters, blobs } };
    const capped = createFlushStage({ maxFileBytes: 200 });
    expect(await createQueueHandler('flush', [capped], deps)([received(job)])).toEqual([]);
    const { handlers, delivered } = engine(world.deps);
    await pumpAll(world, handlers);

    const { tracking } = world.adapters;
    expect(await tracking.getArtifact(TENANT, fileId)).toMatchObject({
      status: 'error',
      error: { code: 'FILE_TOO_LARGE', details: { maxBytes: 200 } },
    });
    expect(stored).toEqual([]);
    expect(delivered).toEqual([]);
    const docs = await outboundDocuments(world, inboundId);
    expect(docs.map((d) => d.status)).toEqual(['ok', 'ok', 'ok']);
    const { batch } = await batchOf(world, await batchFileOf(world, docs[0]?.id ?? ''));
    expect(batch?.status).toBe('flushing');
    expect((await events(world, fileId)).map((e) => e.code)).not.toContain(MERGED_EVENT_CODE);
  });

  it('CR-040 NFR-06 AC6 a merged file at the cap is written and sent', async () => {
    const make = () => [x12Order('A'), x12Order('B')];
    const probe = await mergeWorld({ kind: 'per-run' }, make);
    const [sized] = await flushAndDeliver(probe, (await oneFlushJob(probe)).job);
    const size = Buffer.byteLength(sized?.text ?? '');

    const world = await mergeWorld({ kind: 'per-run' }, make);
    const { job } = await oneFlushJob(world);
    const capped = createFlushStage({ maxFileBytes: size });
    expect(await createQueueHandler('flush', [capped], world.deps)([received(job)])).toEqual([]);
    const { handlers, delivered } = engine(world.deps);
    await pumpAll(world, handlers);
    const [file] = await deliveredFiles(world, delivered);
    expect(Buffer.byteLength(file?.text ?? '')).toBe(size);
  });

  it('WP-715 NFR-06 AC1 createEngineHandlers caps merged files at the deps file cap', async () => {
    const make = () => [x12Order('A'), x12Order('B'), x12Order('C')];
    const world = await mergeWorld({ kind: 'per-run' }, make);
    const { job } = await oneFlushJob(world);
    const fileId = (job as { artifactId: string }).artifactId;
    // The cap the worker reads with `maxFileBytesFrom(env)` goes into the deps.
    const { flush } = createEngineHandlers({ ...world.deps, maxFileBytes: 200 });
    expect(await flush([received(job)])).toEqual([]);
    expect(await world.adapters.tracking.getArtifact(TENANT, fileId)).toMatchObject({
      status: 'error',
      error: { code: 'FILE_TOO_LARGE', details: { maxBytes: 200 } },
    });

    // Without a cap in the deps, the 50 MB default: the same batch is written.
    const open = await mergeWorld({ kind: 'per-run' }, make);
    const { job: again } = await oneFlushJob(open);
    expect(await createEngineHandlers(open.deps).flush([received(again)])).toEqual([]);
    const written = (job: unknown) => (job as { artifactId: string }).artifactId;
    expect(await open.adapters.tracking.getArtifact(TENANT, written(again))).toMatchObject({
      status: 'ok',
      stage: 'enveloped',
    });
  });
});
