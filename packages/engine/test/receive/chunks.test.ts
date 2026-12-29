import type { DocumentJob } from '@spur/domain';
// Files over the chunk limits: one child artifact and one process job per chunk (Q-259).
import type { Artifact } from '@spur/ports';
import { beforeEach, describe, expect, it } from 'vitest';
import { chunkJobFor, LEASE_SECONDS } from '../../src/index.ts';
import { crashAfter, RUN, sweepExpiredLeases, TENANT } from '../framework/support.ts';
import {
  artifact,
  CHANNEL,
  documentsOf,
  processFile,
  ROUTE,
  receive as storedFile,
} from '../parse/support.ts';
import {
  chunkIds,
  drainProcess,
  incoming,
  MANY,
  type ReceiveWorld,
  receive,
  receiveWorld,
  SMALL,
  THREE_CHUNKS,
} from './support.ts';

let world: ReceiveWorld;
beforeEach(async () => {
  world = await receiveWorld();
});

const links = async (id: string): Promise<string[]> =>
  (await world.adapters.tracking.listChildren(TENANT, id)).items.map((c) => c.childId).sort();

const withoutTrace = ({ traceparent: _, ...job }: DocumentJob) => job;

/** Every message is a document of exactly one chunk, and no chunk ran twice. */
async function expectProcessedOnce(fileId: string): Promise<void> {
  const ids = chunkIds(fileId);
  expect(await links(fileId)).toEqual([...ids].sort());
  expect((await artifact(world, fileId)).status).toBe('ok');
  const documents: Artifact[] = [];
  for (const id of ids) {
    expect((await artifact(world, id)).status).toBe('ok');
    documents.push(...(await documentsOf(world, id)));
  }
  expect(documents.map((d) => d.controlRef)).toEqual(
    Array.from({ length: MANY }, (_, i) => `${i + 1}`),
  );
  const parsed = world.metrics.flatMap((m) =>
    m.DocumentsParsed === undefined ? [] : [m.DocumentsParsed as number],
  );
  expect(parsed.sort()).toEqual([200, 500, 500]);
}

describe('fan-out', () => {
  it('REQ-ENG-008 AC7 a small file sends exactly one process job, without a chunk', async () => {
    const { artifact: file } = await receive(world, incoming(SMALL));
    expect(world.batches).toHaveLength(1);
    expect(world.batches[0]?.map(withoutTrace)).toEqual([
      { tenantId: TENANT, artifactId: file.id, stage: 'received', attempt: 0, runId: RUN },
    ]);
    expect(await links(file.id)).toEqual([]);
  });

  it('REQ-ENG-008 REQ-ENG-009 Q-259 AC7 a file cut in three sends three jobs in one batch, each naming its own child', async () => {
    const { artifact: file } = await receive(world, incoming(THREE_CHUNKS));
    expect(file).toMatchObject({ status: 'ok', stage: 'received', editype: 'edifact' });
    const ids = chunkIds(file.id);
    expect(world.batches).toHaveLength(1);
    const [jobs = []] = world.batches;
    expect(jobs.map((j) => [j.artifactId, j.chunk?.index])).toEqual(ids.map((id, i) => [id, i]));
    for (const [i, id] of ids.entries()) {
      const { offset, length } = jobs[i]?.chunk ?? {};
      expect(await artifact(world, id)).toMatchObject({
        kind: 'file',
        direction: 'in',
        stage: 'received',
        status: 'queued',
        runId: RUN,
        routeId: ROUTE,
        channelId: CHANNEL,
        editype: 'edifact',
        parentIds: [file.id],
        blob: { key: file.blob?.key, offset, length },
      });
    }
    await drainProcess(world);
    await expectProcessedOnce(file.id);
  }, 60_000);
});

describe('re-runs', () => {
  const STEPS = [
    'tracking.takeLease',
    'tracking.writeChildGroups',
    'queue.send',
    'tracking.completeStage',
  ] as const;

  it.each(STEPS)(
    'REQ-ENG-004 REQ-ENG-005 Q-259 AC7a a crash after %s, then a second receive, processes every chunk once',
    async (step) => {
      const { deps } = crashAfter(world, step);
      await expect(receive(world, incoming(THREE_CHUNKS), { deps })).rejects.toThrow('crash');
      world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
      const { artifact: file, duplicate } = await receive(world, incoming(THREE_CHUNKS));
      expect(duplicate).toBe(false);
      expect(world.puts).toEqual([file.blob?.key]);
      await drainProcess(world);
      await expectProcessedOnce(file.id);
    },
    60_000,
  );

  it.each(STEPS)(
    'REQ-ENG-005 Q-259 AC7a a crash after %s is repaired by the root job the sweep sends',
    async (step) => {
      const { deps } = crashAfter(world, step);
      await expect(receive(world, incoming(THREE_CHUNKS), { deps })).rejects.toThrow('crash');
      world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
      const swept = await sweepExpiredLeases(world);
      expect(swept).toHaveLength(step === 'tracking.completeStage' ? 0 : 1);
      await drainProcess(world);
      const { artifact: file } = await receive(world, incoming(THREE_CHUNKS));
      await drainProcess(world);
      await expectProcessedOnce(file.id);
    },
    60_000,
  );

  it('REQ-ENG-008 Q-259 AC7a a process job for the root repeats the fan-out and parses nothing', async () => {
    const root = await storedFile(world, THREE_CHUNKS);
    expect(await processFile(world, root.id)).toEqual([]);
    expect(world.metrics.some((m) => m.DocumentsParsed !== undefined)).toBe(false);
    expect(await artifact(world, root.id)).toMatchObject({
      status: 'ok',
      editype: 'edifact',
      routeId: ROUTE,
    });
    expect(world.batches[0]?.map((j) => j.artifactId)).toEqual(chunkIds(root.id));
    await drainProcess(world);
    await expectProcessedOnce(root.id);
  }, 60_000);
});

describe('chunkJobFor', () => {
  it('REQ-ENG-008 Q-259 AC7a rebuilds the job of each chunk from its artifact', async () => {
    const { artifact: file } = await receive(world, incoming(THREE_CHUNKS));
    const [sent = []] = world.batches;
    for (const job of sent) {
      expect(chunkJobFor(await artifact(world, job.artifactId), job.traceparent)).toEqual(job);
    }
    const [id] = chunkIds(file.id);
    const own = chunkJobFor(await artifact(world, id as string));
    await world.adapters.queue.send('process', [own as DocumentJob]);
  });

  it('REQ-ENG-008 Q-259 gives nothing for a root file, a document or a foreign child', async () => {
    const { artifact: file } = await receive(world, incoming(SMALL));
    await drainProcess(world);
    const [document] = await documentsOf(world, file.id);
    expect(chunkJobFor(file)).toBeUndefined();
    expect(chunkJobFor(document as Artifact)).toBeUndefined();
    expect(
      chunkJobFor({ ...(document as Artifact), kind: 'file', stage: 'received' }),
    ).toBeUndefined();
  });

  it('REQ-ENG-008 Q-259 a chunk artifact whose job lost its chunk still parses only its chunk', async () => {
    const { artifact: file } = await receive(world, incoming(THREE_CHUNKS));
    const last = chunkIds(file.id)[2] as string;
    await processFile(world, last);
    expect(await documentsOf(world, last)).toHaveLength(200);
  }, 60_000);
});
