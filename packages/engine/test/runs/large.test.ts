// CR-044: files above the Lambda cap go through the `large` queue, on the memory adapters.
import { SpurError } from '@spur/domain';
import type { CompiledChannel } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import {
  createEngineHandlers,
  createRunFunctions,
  DEFAULT_LARGE_ATTEMPT_LIMIT,
  DEFAULT_LARGE_FILE_MAX_BYTES,
  type EngineDeps,
  fileLimitsFrom,
  LEASE_SECONDS,
  largeAttemptLimitFrom,
  largeFileMaxBytesFrom,
  type StageDefinition,
  sweepExpiredLeases,
} from '../../src/index.ts';
import { createWorld, jobFor, newFile, received, stage, TENANT } from '../framework/support.ts';
import { artifact, BUYER, CHANNEL, documentsOf, leg, SUPPLIER } from '../parse/support.ts';
import { incoming, MANY, SMALL, THREE_CHUNKS } from '../receive/support.ts';
import { bundle, publish, ruleFor } from '../translate/support.ts';
import {
  ACTOR,
  descendants,
  type FlowSetup,
  type FlowWorld,
  filesIn,
  flowWorld,
  push,
  runOf,
  work,
} from './support.ts';

const SMALL_BYTES = Buffer.byteLength(SMALL);

/** A flow world whose worker has the large-file path with these caps. */
async function largeWorld(
  maxFileBytes: number,
  largeFileMaxBytes = 10 * SMALL_BYTES,
  setup: FlowSetup = {},
): Promise<FlowWorld> {
  const world = await flowWorld(setup);
  const deps = { ...world.deps, maxFileBytes, largeFileMaxBytes };
  return { ...world, deps, runs: createRunFunctions(deps) };
}

const queues = (world: FlowWorld) => world.jobs.map((j) => j.queue);

describe('the large-file caps (CR-044)', () => {
  it('NFR-06 CR-044 SPUR_LARGE_FILE_MAX_BYTES defaults to 2 GiB and is read like SPUR_MAX_FILE_BYTES', () => {
    expect(DEFAULT_LARGE_FILE_MAX_BYTES).toBe(2 * 1024 ** 3);
    expect(largeFileMaxBytesFrom({})).toBe(2_147_483_648);
    expect(largeFileMaxBytesFrom({ SPUR_LARGE_FILE_MAX_BYTES: '5000' })).toBe(5000);
    for (const SPUR_LARGE_FILE_MAX_BYTES of ['0', '-1', '2GiB', '', '1.5']) {
      expect(() => largeFileMaxBytesFrom({ SPUR_LARGE_FILE_MAX_BYTES })).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
    }
  });

  it('NFR-06 CR-044 the worker limits hold both caps, and a large cap below the Lambda cap is refused', () => {
    expect(fileLimitsFrom({})).toEqual({
      maxFileBytes: 52_428_800,
      largeFileMaxBytes: 2_147_483_648,
    });
    expect(
      fileLimitsFrom({ SPUR_MAX_FILE_BYTES: '100', SPUR_LARGE_FILE_MAX_BYTES: '100' }),
    ).toEqual({ maxFileBytes: 100, largeFileMaxBytes: 100 });
    expect(() =>
      fileLimitsFrom({ SPUR_MAX_FILE_BYTES: '100', SPUR_LARGE_FILE_MAX_BYTES: '99' }),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
  });
});

describe('receive routes by size (CR-044)', () => {
  it('NFR-06 CR-044 AC1 a file of the Lambda cap plus one byte is stored and its process job goes to large', async () => {
    const world = await largeWorld(SMALL_BYTES - 1);
    const file = await push(world, SMALL);
    expect(file).toMatchObject({ status: 'queued', stage: 'received' });
    expect(file.blob).toMatchObject({ length: SMALL_BYTES });
    expect(world.jobs).toMatchObject([{ queue: 'large', job: { artifactId: file.id } }]);
    expect(world.jobs[0]?.job.chunk).toBeUndefined();

    await work(world);
    expect(await artifact(world, file.id)).toMatchObject({ status: 'ok' });
    expect(queues(world)).toEqual(['large', 'deliver']);
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(1);
  });

  it('NFR-06 CR-044 AC1 a file at the Lambda cap goes to process', async () => {
    const world = await largeWorld(SMALL_BYTES);
    const file = await push(world, SMALL);
    expect(queues(world)).toEqual(['process']);
    expect(file.blob?.length).toBeUndefined();
  });

  it('NFR-08 CR-044 AC2 a file above the large-file cap fails with FILE_TOO_LARGE and stores nothing', async () => {
    const world = await largeWorld(SMALL_BYTES - 10, SMALL_BYTES - 1);
    const created = vi.spyOn(world.adapters.tracking, 'createArtifact');
    const put = vi.spyOn(world.adapters.blobs, 'put');
    await expect(push(world, SMALL)).rejects.toMatchObject({
      code: 'FILE_TOO_LARGE',
      details: { maxBytes: SMALL_BYTES - 1 },
    });
    expect(created).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(world.jobs).toEqual([]);
  });

  it('NFR-08 CR-044 AC2 a listed size above the large-file cap fails before the download', async () => {
    const world = await largeWorld(SMALL_BYTES - 10, SMALL_BYTES - 1);
    const { channels } = await world.adapters.configSnapshots.current(TENANT);
    const channel = channels.find((c) => c.id === CHANNEL) as CompiledChannel;
    const open = vi.fn();
    const file = { ...incoming(SMALL), size: SMALL_BYTES, open };
    await expect(
      world.runs.eventSink.receive(TENANT, channel, file, { runId: crypto.randomUUID() }),
    ).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
    expect(open).not.toHaveBeenCalled();
  });
});

describe('the large handler (CR-044)', () => {
  it('REQ-ENG-008 CR-044 AC3 a large EDIFACT file is scanned on large, split into chunk jobs on process, and every document is processed once', async () => {
    const world = await largeWorld(1_000, Buffer.byteLength(THREE_CHUNKS));
    // No mapping runs, which keeps 1,200 documents fast.
    await publish(world, { translationRules: [] });
    const file = await push(world, THREE_CHUNKS);
    expect(queues(world)).toEqual(['large']);
    await work(world);

    expect(world.jobs.slice(1).map(({ queue, job }) => [queue, job.chunk?.index])).toEqual([
      ['process', 0],
      ['process', 1],
      ['process', 2],
    ]);
    const documents = (await descendants(world, file.id)).filter((a) => a.kind === 'document');
    expect(documents).toHaveLength(MANY);
    expect(new Set(documents.map((d) => d.id)).size).toBe(MANY);
    expect(await runOf(world, file.runId)).toMatchObject({
      status: 'error',
      counts: { pending: 0, ok: 1 + 3, error: MANY },
    });
  }, 30_000);

  it('CR-044 AC4 a single-document JSON file above the Lambda cap is parsed and translated on large', async () => {
    const source = `import { defineMapping } from '@spur/mapping-sdk';
export default defineMapping({
  from: { editype: 'json', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    out.set('header', { orderNumber: inn.require('header', 'orderNumber'), orderDate: '2026-12-21' });
    return out;
  },
});
`;
    const json = { editype: 'json' as const, messageType: 'acme_order_v1' };
    const mapping = await bundle(source, { id: 'j1', from: json, to: json });
    const order = JSON.stringify({
      header: { orderNumber: 'PO-BIG', orderDate: '2026-12-21', buyer: { id: 'B-7', name: 'x' } },
      lines: Array.from({ length: 50 }, (_, i) => ({ lineNumber: i + 1, item: 'W', quantity: 1 })),
    });
    const world = await largeWorld(100, 10 * order.length, {
      leg: { messageType: 'acme_order_v1' },
    });
    const config = await world.adapters.configSnapshots.current(TENANT);
    await publish(world, {
      mappingBundles: [mapping],
      translationRules: [ruleFor(mapping)],
      routes: config.routes.map((r) => ({
        ...r,
        inbound: [
          leg({
            messageType: 'acme_order_v1',
            fixedFromPartnerId: BUYER,
            fixedToPartnerId: SUPPLIER,
            unknownPartnerPolicy: 'accept',
          }),
        ],
      })),
    });
    const file = await push(world, order, 'order.json');
    await work(world);

    expect(queues(world)[0]).toBe('large');
    const [document] = await documentsOf(world, file.id);
    expect(document).toMatchObject({ kind: 'document', stage: 'parsed', status: 'ok' });
    const [output] = await documentsOf(world, document?.id ?? '');
    expect(output).toMatchObject({ stage: 'translated', mappingVersionId: 'j1-v3' });
    const written = Object.values(await filesIn(world.folders.out));
    expect(written.map((text) => JSON.parse(text).header.orderNumber)).toEqual(['PO-BIG']);
  });

  it('CR-044 AC5 a deliver job for an outbound file above the Lambda cap is sent to large and delivered', async () => {
    const world = await largeWorld(20);
    const file = await push(world, SMALL);
    await work(world);

    expect(queues(world)).toEqual(['large', 'deliver', 'large']);
    const outbound = (await descendants(world, file.id)).find((a) => a.kind === 'file');
    expect(outbound).toMatchObject({ direction: 'out', stage: 'sent', status: 'ok' });
    expect(world.jobs[2]?.job).toMatchObject({ artifactId: outbound?.id, stage: 'enveloped' });
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(1);
  });

  it('REQ-ENG-003 CR-044 a job of a large file that reaches process is passed on to large', async () => {
    const world = await largeWorld(SMALL_BYTES - 1);
    const file = await push(world, SMALL);
    const [first] = world.jobs;
    if (first === undefined) throw new Error('no job');
    // As a retry, a resend or the queued sweep would send it.
    await world.adapters.queue.send('process', [first.job]);
    await work(world);

    expect(queues(world).slice(0, 3)).toEqual(['large', 'process', 'large']);
    expect(await artifact(world, file.id)).toMatchObject({ status: 'ok' });
    // The lease let one of the two large jobs run; the other found none.
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(1);
  });
});

describe('the large path after a restart (#346 review)', () => {
  it('REQ-ENG-008 CR-044 a reprocessed large file keeps its size and runs on large', async () => {
    const world = await largeWorld(SMALL_BYTES - 1);
    const file = await push(world, SMALL);
    await work(world);
    world.jobs.length = 0;

    const { run } = await world.runs.reprocessFiles(TENANT, [file.id], ACTOR);
    await work(world);
    expect(queues(world)).toContain('large');
    const again = (await documentsOf(world, file.id)).find((a) => a.kind === 'file');
    expect(again?.blob).toMatchObject({ length: SMALL_BYTES });
    expect(await runOf(world, run.id)).toMatchObject({ status: 'ok' });
  });

  it('REQ-ENG-003 CR-044 a job of a large file left processing with an expired lease is passed on to large', async () => {
    const world = await largeWorld(SMALL_BYTES - 1);
    const file = await push(world, SMALL);
    const [first] = world.jobs;
    if (first === undefined) throw new Error('no job');
    // A sweep that sent the job and died before moving the item back to queued.
    await world.adapters.tracking.takeLease(TENANT, file.id, { stage: 'received' }, 1);
    world.adapters.clock.advanceSeconds(5);
    // Drop the original large job, so only a forwarded one can run the file.
    const none = async () => [];
    await world.adapters.queue.pump({
      ingest: none,
      process: none,
      flush: none,
      deliver: none,
      large: none,
      webhook: none,
    });
    world.jobs.length = 0;
    await world.adapters.queue.send('process', [first.job]);
    await work(world);
    expect(queues(world).slice(0, 2)).toEqual(['process', 'large']);
    expect(await artifact(world, file.id)).toMatchObject({ status: 'ok' });
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(1);
  });
});

describe('a large job longer than the base lease (#346 review)', () => {
  it('REQ-ENG-003 CR-044 the sweep leaves a running large job alone and it finishes once', async () => {
    const world = await createWorld();
    const id = await newFile(world);
    const sweeps: number[] = [];
    let runs = 0;
    const slow = stage(async () => {
      runs += 1;
      // Ten minutes in: past LEASE_SECONDS, well within the large lease.
      world.adapters.clock.advanceSeconds(2 * LEASE_SECONDS);
      const swept = await sweepExpiredLeases(
        { tracking: world.adapters.tracking, queue: world.adapters.queue },
        world.adapters.clock.now(),
      );
      sweeps.push(swept.requeued);
      return {};
    });
    const handlers = createEngineHandlers(world.deps, [slow]);
    expect(await handlers.large([received(jobFor(id))])).toEqual([]);
    expect(sweeps).toEqual([0]);
    expect(await artifact(world, id)).toMatchObject({ status: 'ok' });
    world.adapters.clock.advanceSeconds(3600);
    expect(await world.adapters.queue.pump(handlers)).toBe(0);
    expect(runs).toBe(1);
  });
});

describe('the large attempt cap (Q-800 revised, CR-048)', () => {
  const unreachable = () => new SpurError('CHANNEL_UNREACHABLE', 'partner down');

  async function capWorld(
    run: (n: number, lastAttempt: boolean) => Promise<object>,
    over: Partial<EngineDeps> = {},
  ) {
    const world = await createWorld();
    const id = await newFile(world);
    let n = 0;
    const handlers = createEngineHandlers({ ...world.deps, ...over }, [
      stage(async ({ lastAttempt }) => {
        n += 1;
        return (await run(n, lastAttempt)) as Awaited<ReturnType<StageDefinition['run']>>;
      }),
    ]);
    // Each Fargate task gets a fresh message: receive count 1 every time (Q-800).
    const attempt = () => handlers.large([received(jobFor(id), 1)]);
    return { world, id, attempt, calls: () => n };
  }

  it('Q-800 CR-048 a persistently failing large job stops after 3 attempts with its own error', async () => {
    const seen: boolean[] = [];
    const { world, id, attempt, calls } = await capWorld(async (_n, last) => {
      seen.push(last);
      throw unreachable();
    });
    expect(DEFAULT_LARGE_ATTEMPT_LIMIT).toBe(3);
    expect(await attempt()).toEqual(['m1']);
    expect(await attempt()).toEqual(['m1']);
    expect(await attempt()).toEqual([]);
    expect(seen).toEqual([false, false, true]);
    expect(await artifact(world, id)).toMatchObject({
      status: 'error',
      attempt: 3,
      error: { code: 'CHANNEL_UNREACHABLE' },
    });
    expect(await attempt()).toEqual([]);
    expect(calls()).toBe(3);
  });

  it('Q-800 CR-048 the cap is configurable', async () => {
    const { world, id, attempt, calls } = await capWorld(
      async () => {
        throw unreachable();
      },
      { largeAttemptLimit: 1 },
    );
    expect(await attempt()).toEqual([]);
    expect(await artifact(world, id)).toMatchObject({ status: 'error' });
    expect(calls()).toBe(1);
    expect(largeAttemptLimitFrom({})).toBe(3);
    expect(largeAttemptLimitFrom({ SPUR_LARGE_ATTEMPT_LIMIT: '5' })).toBe(5);
    for (const bad of ['0', '-1', 'x', '1.5']) {
      expect(() => largeAttemptLimitFrom({ SPUR_LARGE_ATTEMPT_LIMIT: bad })).toThrow(
        /SPUR_LARGE_ATTEMPT_LIMIT/,
      );
    }
  });

  it('Q-800 CR-048 a large job that succeeds on attempt 2 finishes normally', async () => {
    const { world, id, attempt, calls } = await capWorld(async (n) => {
      if (n === 1) throw unreachable();
      return {};
    });
    expect(await attempt()).toEqual(['m1']);
    expect(await attempt()).toEqual([]);
    expect(await artifact(world, id)).toMatchObject({ status: 'ok', attempt: 2 });
    expect(calls()).toBe(2);
  });

  it('Q-800 CR-048 attempts that died without settling count, and the next one fails the file', async () => {
    const { world, id, attempt, calls } = await capWorld(async () => ({}));
    const { tracking, clock } = world.adapters;
    for (let i = 0; i < 3; i++) {
      // A task that took the lease and died: out of memory, the task timeout.
      await tracking.takeLease(TENANT, id, { stage: 'received', countAttempt: true }, 1);
      clock.advanceSeconds(2);
    }
    expect(await attempt()).toEqual([]);
    expect(await artifact(world, id)).toMatchObject({
      status: 'error',
      error: { code: 'INTERNAL', details: { attempts: 3 } },
    });
    expect(calls()).toBe(0);
  });

  it('Q-800 CR-048 jobs on other queues count no attempts', async () => {
    const world = await createWorld();
    const id = await newFile(world);
    const handlers = createEngineHandlers(world.deps, [stage(async () => ({}))]);
    expect(await handlers.process([received(jobFor(id), 1)])).toEqual([]);
    expect(await artifact(world, id)).toMatchObject({ status: 'ok', attempt: 0 });
  });
});
