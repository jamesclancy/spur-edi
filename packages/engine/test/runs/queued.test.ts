import { asDocumentJob, type DocumentJob, type JobMessage } from '@spur/domain';
// WP-311c: seal before sending (Q-295) and the queued safety net over the run flow (CR-035).
// AC2, AC3, AC3a, AC3b: bulk retry and reprocess killed or failing around their sends. AC4: an ingest
// whose process job is lost. AC10 (Q-294): a merged interchange file whose deliver job is lost.
import type { CompiledConfig, QueueName, TrackingStore } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import {
  createRunFunctions,
  REQUEUE_DELAY_SECONDS,
  STALE_QUEUED_SECONDS,
  sweepStaleQueued,
} from '../../src/index.ts';
import { outLeg } from '../envelope/support.ts';
import { crashAfter, TENANT, type World } from '../framework/support.ts';
import { artifact, documentsOf, interchange, ordersMessage } from '../parse/support.ts';
import { SMALL } from '../receive/support.ts';
import { bundle, mappingSource, publish, ruleFor } from '../translate/support.ts';
import {
  ACTOR,
  descendants,
  type FlowWorld,
  filesIn,
  flowWorld,
  push,
  pushAndWork,
  runOf,
  work,
} from './support.ts';

const FIXED = mappingSource("return order('FIXED-' + po);");
/** One more root than a send batch holds, so a bulk run sends two batches. */
const ROOTS = 11;

async function publishMapping(world: World, source: string): Promise<void> {
  const mapping = { ...(await bundle(source)), mappingVersionId: 'm1-v4', version: 4 };
  await publish(world, { mappingBundles: [mapping], translationRules: [ruleFor(mapping)] });
}

const routesWith = async (
  world: World,
  change: Partial<CompiledConfig['routes'][number]>,
): Promise<void> => {
  const { routes } = await world.adapters.configSnapshots.current(TENANT);
  await publish(world, { routes: routes.map((r) => ({ ...r, ...change })) });
};

/**
 * `ROOTS` documents in error, each from one file of `ROOTS` messages; a mapping is then published.
 * They fail for want of a translation rule rather than with a throwing mapping: the retry is the
 * same, and the first pass starts no script worker, which is most of what these tests cost.
 */
async function failedDocuments(world: FlowWorld): Promise<string[]> {
  await publish(world, { translationRules: [] });
  const body = interchange(Array.from({ length: ROOTS }, (_, i) => ordersMessage(`${i + 1}`)));
  const file = await pushAndWork(world, body);
  const documents = await documentsOf(world, file.id);
  expect(documents.map((d) => d.error?.code)).toEqual(Array(ROOTS).fill('NO_TRANSLATION'));
  await publishMapping(world, FIXED);
  const ids = documents.map((d) => d.id);
  return ids;
}

/** `count` received files, each processed to ok. */
async function receivedFiles(world: FlowWorld, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let n = 1; n <= count; n++) {
    ids.push((await pushAndWork(world, SMALL.replace('PO-1', `PO-${n}`))).id);
  }
  return ids;
}

/** Waits out the age limit, runs the queued sweep, then runs every job it sent. */
async function netCatchesUp(world: World): Promise<number> {
  const { tracking, queue, clock } = world.adapters;
  clock.advanceSeconds(STALE_QUEUED_SECONDS + 1);
  const { resent } = await sweepStaleQueued({ tracking, queue, log: world.deps.log }, clock.now());
  clock.advanceSeconds(REQUEUE_DELAY_SECONDS);
  await work(world);
  return resent;
}

/** Counts the calls that completed `runId`. */
function completions(tracking: TrackingStore, runId: () => string | undefined): () => number {
  let count = 0;
  const complete = tracking.completeRun.bind(tracking);
  vi.spyOn(tracking, 'completeRun').mockImplementation(async (tenantId, id, input) => {
    const result = await complete(tenantId, id, input);
    if (id === runId()) count += 1;
    return result;
  });
  return () => count;
}

/** Replaces the queue's send, keeping the flow world's record of jobs. */
function onSend(
  world: FlowWorld,
  hook: (
    send: (name: QueueName, jobs: JobMessage[], opts?: { delaySeconds?: number }) => Promise<void>,
    name: QueueName,
    jobs: DocumentJob[],
    opts?: { delaySeconds?: number },
  ) => Promise<void>,
): void {
  const mocked = vi.mocked(world.adapters.queue.send);
  const impl = mocked.getMockImplementation();
  if (impl === undefined) throw new Error('the flow world records its sends');
  mocked.mockImplementation((name, jobs, opts) => hook(impl, name, jobs.map(asDocumentJob), opts));
}

/** The run a bulk call created: the one run with this trigger. */
async function bulkRunId(world: World, trigger: 'retry' | 'reprocess'): Promise<string> {
  const { items } = await world.adapters.tracking.listRuns(TENANT, { trigger: [trigger] });
  expect(items).toHaveLength(1);
  return (items[0] as { id: string }).id;
}

describe('a bulk run killed after its seal (Q-295)', () => {
  it('Q-293 Q-295 AC2 REQ-ENG-004 NFR-09 a retry killed before its first send has every root processed once by the net, and the run completes once', async () => {
    const world = await flowWorld();
    const ids = await failedDocuments(world);
    let runId: string | undefined;
    const completed = completions(world.adapters.tracking, () => runId);
    world.jobs.length = 0;

    const { deps } = crashAfter(world, 'tracking.sealRun');
    await expect(createRunFunctions(deps).retryArtifacts(TENANT, ids, ACTOR)).rejects.toThrow(
      'crash after tracking.sealRun',
    );
    runId = await bulkRunId(world, 'retry');
    expect(world.jobs).toEqual([]);
    const sealed = await runOf(world, runId);
    expect(sealed).toMatchObject({ status: 'running', counts: { pending: ROOTS, ok: 0 } });
    expect(sealed).not.toHaveProperty('open');
    for (const id of ids) expect((await artifact(world, id)).status).toBe('queued');

    expect(await netCatchesUp(world)).toBe(ROOTS);
    for (const id of ids) {
      expect(await artifact(world, id)).toMatchObject({ status: 'ok', runId });
      // No duplicate children: one translated document and one sent file each.
      expect((await descendants(world, id)).map((a) => [a.stage, a.status])).toEqual([
        ['translated', 'ok'],
        ['sent', 'ok'],
      ]);
    }
    expect(await runOf(world, runId)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 3 * ROOTS, error: 0 },
    });
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(ROOTS);
    expect(completed()).toBe(1);
  });

  it('Q-293 Q-295 AC2 REQ-ENG-005 a retry killed between two send batches finishes the sent roots, the net sends the rest, and the run completes once', async () => {
    const world = await flowWorld();
    const ids = await failedDocuments(world);
    let runId: string | undefined;
    const completed = completions(world.adapters.tracking, () => runId);
    world.jobs.length = 0;

    const { deps } = crashAfter(world, 'queue.send', 1);
    await expect(createRunFunctions(deps).retryArtifacts(TENANT, ids, ACTOR)).rejects.toThrow();
    runId = await bulkRunId(world, 'retry');
    expect(world.jobs).toHaveLength(10);
    await work(world);
    expect(await runOf(world, runId)).toMatchObject({
      status: 'running',
      counts: { pending: ROOTS - 10, ok: 30 },
    });

    expect(await netCatchesUp(world)).toBe(ROOTS - 10);
    for (const id of ids) expect((await descendants(world, id)).length).toBe(2);
    expect(await runOf(world, runId)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 3 * ROOTS, error: 0 },
    });
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(ROOTS);
    expect(completed()).toBe(1);
  });

  it('Q-293 Q-295 AC3 a reprocess killed before its first send has every new root processed once, and the run completes', async () => {
    const world = await flowWorld();
    const [file] = await receivedFiles(world, 1);
    const { deps } = crashAfter(world, 'tracking.sealRun');
    await expect(
      createRunFunctions(deps).reprocessFiles(TENANT, [file as string], ACTOR),
    ).rejects.toThrow('crash after tracking.sealRun');
    const runId = await bulkRunId(world, 'reprocess');
    expect(await runOf(world, runId)).toMatchObject({ status: 'running', counts: { pending: 1 } });

    expect(await netCatchesUp(world)).toBe(1);
    expect(await runOf(world, runId)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 4, error: 0 },
    });
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(2);
  });

  it('Q-293 Q-295 AC3 a reprocess killed between two send batches processes each new root once, and the run completes once', async () => {
    const world = await flowWorld();
    const files = await receivedFiles(world, ROOTS);
    let runId: string | undefined;
    const completed = completions(world.adapters.tracking, () => runId);
    const { deps } = crashAfter(world, 'queue.send', 1);
    await expect(createRunFunctions(deps).reprocessFiles(TENANT, files, ACTOR)).rejects.toThrow();
    runId = await bulkRunId(world, 'reprocess');
    await work(world);
    expect((await runOf(world, runId)).status).toBe('running');

    expect(await netCatchesUp(world)).toBe(ROOTS - 10);
    expect(await runOf(world, runId)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 4 * ROOTS, error: 0 },
    });
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(2 * ROOTS);
    expect(completed()).toBe(1);
  });
});

describe('seal, send, check (Q-295)', () => {
  it('Q-295 CR-031 AC3a a batch whose send throws is undone and reported, the other batch is sent, and the run completes once its sent roots finish', async () => {
    const world = await flowWorld();
    const ids = await failedDocuments(world);
    let process = 0;
    onSend(world, async (send, name, jobs, opts) => {
      // The retry's second batch fails; every other send goes through.
      if (name === 'process' && jobs.length === ROOTS - 10 && ++process === 1) {
        throw new Error('queue down');
      }
      return send(name, jobs, opts);
    });
    const { run, problems } = await world.runs.retryArtifacts(TENANT, ids, ACTOR);
    expect(problems).toEqual([
      { index: 10, id: ids[10], code: 'INTERNAL', message: 'The item could not be started' },
    ]);
    expect(await artifact(world, ids[10] as string)).toMatchObject({ status: 'error' });
    expect(run.status).toBe('running');
    await work(world);
    expect(await runOf(world, run.id)).toMatchObject({
      status: 'error',
      counts: { pending: 0, ok: 30, error: 1 },
    });
  });

  it('Q-295 CR-031 AC3a a bulk run whose every send throws completes at once', async () => {
    const world = await flowWorld();
    const files = await receivedFiles(world, ROOTS);
    onSend(world, async () => {
      throw new Error('queue down');
    });
    const { run, problems } = await world.runs.reprocessFiles(TENANT, files, ACTOR);
    expect(problems).toHaveLength(ROOTS);
    expect(run).toMatchObject({ status: 'ok' });
    expect(await runOf(world, run.id)).toMatchObject({ counts: { pending: 0, ok: 0, error: 0 } });
  });

  it('Q-295 CR-031 AC3b the run is sealed before its first job is sent, and roots that finish before the last batch do not complete it', async () => {
    const world = await flowWorld();
    const ids = await failedDocuments(world);
    const { tracking } = world.adapters;
    const order: string[] = [];
    const seal = tracking.sealRun.bind(tracking);
    let runId: string | undefined;
    vi.spyOn(tracking, 'sealRun').mockImplementation(async (tenantId, id) => {
      order.push('seal');
      runId = id;
      await seal(tenantId, id);
    });
    const completed = completions(tracking, () => runId);
    const between: unknown[] = [];
    let batches = 0;
    onSend(world, async (send, name, jobs, opts) => {
      // The roots' own jobs, not the jobs their stages send.
      const ours = runId !== undefined && jobs.every((j) => ids.includes(j.artifactId));
      if (ours) order.push(`send ${jobs.length}`);
      await send(name, jobs, opts);
      if (ours && ++batches === 1) {
        // The first batch's roots all finish before the second batch is sent.
        await work(world);
        const { status, counts } = await runOf(world, runId as string);
        between.push(status, counts);
      }
    });
    const { run } = await world.runs.retryArtifacts(TENANT, ids, ACTOR);
    expect(order).toEqual(['seal', 'send 10', `send ${ROOTS - 10}`]);
    expect(between).toEqual(['running', { pending: ROOTS - 10, ok: 30, error: 0 }]);
    expect(run.status).toBe('running');
    await work(world);
    expect(await runOf(world, run.id)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, ok: 3 * ROOTS, error: 0 },
    });
    expect(completed()).toBe(1);
  });

  it('Q-295 CR-031 AC3b a retry killed before its seal leaves the run running and open, even once the net has run its roots', async () => {
    const world = await flowWorld();
    const ids = await failedDocuments(world);
    const { deps } = crashAfter(world, 'tracking.transitionStatus', 1);
    await expect(createRunFunctions(deps).retryArtifacts(TENANT, ids, ACTOR)).rejects.toThrow();
    const runId = await bulkRunId(world, 'retry');
    expect(await runOf(world, runId)).toMatchObject({ status: 'running', open: true });
    expect(await netCatchesUp(world)).toBeGreaterThan(0);
    const after = await runOf(world, runId);
    expect(after).toMatchObject({ status: 'running', open: true, counts: { pending: 0 } });
    expect(after.counts.ok).toBeGreaterThan(0);
  });
});

describe('lost jobs outside bulk runs (CR-035)', () => {
  it('CR-035 AC4 REQ-ENG-005 an inbound file whose process job is lost is processed once after the age limit, and its run completes', async () => {
    const world = await flowWorld();
    let dropped = false;
    onSend(world, async (send, name, jobs, opts) => {
      if (name === 'process' && !dropped) {
        dropped = true;
        return;
      }
      return send(name, jobs, opts);
    });
    const file = await push(world, SMALL);
    await work(world);
    expect(await artifact(world, file.id)).toMatchObject({ status: 'queued', version: 1 });

    expect(await netCatchesUp(world)).toBe(1);
    expect(await artifact(world, file.id)).toMatchObject({ status: 'ok' });
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(1);
    expect(await runOf(world, file.runId)).toMatchObject({
      status: 'ok',
      counts: { pending: 0, error: 0 },
    });
  });

  it('CR-035 AC10 Q-294 a merged interchange file whose deliver job is lost is re-sent and delivered', async () => {
    const world = await flowWorld();
    await routesWith(world, { outbound: [outLeg({ mergePolicy: { kind: 'per-run' } })] });
    let lost: string | undefined;
    onSend(world, async (send, name, jobs, opts) => {
      if (name === 'deliver' && lost === undefined) {
        lost = jobs[0]?.artifactId;
        return;
      }
      return send(name, jobs, opts);
    });
    await pushAndWork(world, SMALL);
    const merged = await artifact(world, lost as string);
    expect(merged).toMatchObject({ kind: 'file', stage: 'enveloped', status: 'queued' });
    expect(await filesIn(world.folders.out)).toEqual({});

    world.jobs.length = 0;
    expect(await netCatchesUp(world)).toBe(1);
    expect(world.jobs).toMatchObject([{ queue: 'deliver', job: { artifactId: lost } }]);
    expect(await artifact(world, lost as string)).toMatchObject({ status: 'ok', stage: 'sent' });
    expect(Object.keys(await filesIn(world.folders.out))).toHaveLength(1);
  });
});
