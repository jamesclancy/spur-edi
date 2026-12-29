// Shared by the merge tests (WP-306b): a world whose outbound leg merges, runs of inbound files, a
// queue that duplicates and reorders flush messages, and helpers to run every job and read the files.
import { asDocumentJob, type DocumentJob, type MergePolicy, newId } from '@spur/domain';
import type {
  Artifact,
  JobHandler,
  JobQueue,
  MergeBatch,
  QueueName,
  ScriptOutputDocument,
} from '@spur/ports';
import {
  createEngineHandlers,
  createEnvelopeStep,
  createProcessStage,
  createQueueHandler,
  createTranslateStep,
  type EngineDeps,
  MERGE_BATCH_EVENT_CODE,
  type MergeBatchRef,
} from '../../src/index.ts';
import {
  DEMO_850,
  EDIFACT_SETTINGS,
  ordersFile,
  outLeg,
  profile,
  X12_SETTINGS,
} from '../envelope/support.ts';
import { jobFor, readObject, received, TENANT, type World } from '../framework/support.ts';
import { ALL_GRAMMARS, CHANNEL, documentsOf, grammarRow } from '../parse/support.ts';
import {
  bundle,
  mappingSource,
  publish,
  stubRuntime,
  translateWorld,
  withScripts,
} from '../translate/support.ts';

/**
 * A world whose one outbound leg merges with `policy`; the mapping makes `outputs()` per document.
 * `envelopeProfiles` replace the default X12 and EDIFACT profiles.
 */
export async function mergeWorld(
  mergePolicy: MergePolicy,
  outputs: () => ScriptOutputDocument[],
  envelopeProfiles = [profile('p-edifact', EDIFACT_SETTINGS), profile('p-x12', X12_SETTINGS)],
): Promise<World> {
  const world = await translateWorld(await bundle(mappingSource('')), {
    grammars: [...ALL_GRAMMARS, DEMO_850].map((g) => grammarRow(g)),
  });
  const { routes } = await world.adapters.configSnapshots.current(TENANT);
  await publish(world, {
    routes: routes.map((r) => ({ ...r, outbound: [outLeg({ mergePolicy })] })),
    envelopeProfiles,
  });
  const { runtime } = stubRuntime(() => ({ outputs: outputs() }));
  const deps = withScripts(world, runtime);
  return { ...world, deps, adapters: { ...world.adapters, scripts: runtime } };
}

/** Creates a run, then one received inbound file in it per entry of `files`. */
export async function receiveRun(world: World, files: string[] = [ordersFile()]) {
  const { tracking, blobs, clock } = world.adapters;
  const runId = newId(clock);
  await tracking.createRun(TENANT, {
    id: runId,
    trigger: 'event',
    startedAt: clock.now().toISOString(),
  });
  const ids: string[] = [];
  for (const text of files) {
    const id = newId(clock);
    const key = `t/${TENANT}/in/2026/12/23/${id}`;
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

/** Runs the process job of each file, all at the same time. */
export async function processAll(
  world: World,
  ids: readonly string[],
  deps: EngineDeps = world.deps,
): Promise<string[]> {
  const stage = createProcessStage([createTranslateStep(), createEnvelopeStep()]);
  const failed = await Promise.all(
    ids.map((id) =>
      createQueueHandler('process', [stage], deps)([received(jobFor(id), 1, `m-${id}`)]),
    ),
  );
  return failed.flat();
}

/**
 * Every engine queue, with deliver jobs taken instead of run: `deliver` collects them. `flushes`
 * counts the flush messages handled.
 */
export function engine(deps: EngineDeps) {
  const delivered: DocumentJob[] = [];
  const flushes: DocumentJob[] = [];
  const handlers = createEngineHandlers(deps);
  const flush: JobHandler = async (batch) => {
    flushes.push(...batch.map((m) => asDocumentJob(m.job)));
    return handlers.flush(batch);
  };
  const deliver: JobHandler = async (batch) => {
    delivered.push(...batch.map((m) => asDocumentJob(m.job)));
    return [];
  };
  return { handlers: { ...handlers, flush, deliver }, delivered, flushes };
}

/** Pumps until nothing is due now. */
export async function pumpAll(
  world: World,
  handlers: Record<QueueName, JobHandler>,
): Promise<void> {
  while ((await world.adapters.queue.pump(handlers)) > 0);
}

/** Moves the clock on in steps, pumping after each, for `seconds` in all. */
export async function waitFor(
  world: World,
  handlers: Record<QueueName, JobHandler>,
  seconds: number,
  step = 30,
): Promise<void> {
  await pumpAll(world, handlers);
  for (let passed = 0; passed < seconds; passed += step) {
    world.adapters.clock.advanceSeconds(Math.min(step, seconds - passed));
    await pumpAll(world, handlers);
  }
}

/** Deps whose queue sends every flush message twice, the second copy first, in reverse order. */
export function duplicatingFlushes(world: World): { deps: EngineDeps; sent: () => number } {
  const { queue } = world.adapters;
  let sent = 0;
  const faulty: JobQueue = {
    send: async (name, jobs, opts) => {
      if (name !== 'flush') return queue.send(name, jobs, opts);
      sent += jobs.length;
      await queue.send(name, [...jobs].reverse(), opts);
      await queue.send(name, jobs, opts);
    },
  };
  return {
    deps: { ...world.deps, adapters: { ...world.deps.adapters, queue: faulty } },
    sent: () => sent,
  };
}

/**
 * Deps whose queue loses flush messages (a dead-letter queue, a purge): each flush job sent is
 * dropped while `lose` says so for it, counted from 1. `lost` lists the dropped jobs.
 */
export function losingFlushes(
  world: World,
  lose: (n: number, job: DocumentJob) => boolean = () => true,
): { deps: EngineDeps; lost: DocumentJob[]; sent: { job: DocumentJob; delaySeconds?: number }[] } {
  const { queue } = world.adapters;
  const lost: DocumentJob[] = [];
  const sent: { job: DocumentJob; delaySeconds?: number }[] = [];
  let n = 0;
  const losing: JobQueue = {
    send: async (name, jobs, opts) => {
      if (name !== 'flush') return queue.send(name, jobs, opts);
      const kept: DocumentJob[] = [];
      for (const job of jobs.map(asDocumentJob)) {
        sent.push({ job, ...(opts?.delaySeconds === undefined ? {} : opts) });
        if (lose(++n, job)) lost.push(job);
        else kept.push(job);
      }
      if (kept.length > 0) await queue.send(name, kept, opts);
    },
  };
  return {
    deps: { ...world.deps, adapters: { ...world.deps.adapters, queue: losing } },
    lost,
    sent,
  };
}

/** The outbound document's merge batch file: its child of kind `file`. */
export async function batchFileOf(world: World, documentId: string): Promise<Artifact> {
  const [file] = (await documentsOf(world, documentId)).filter((a) => a.kind === 'file');
  if (file === undefined) throw new Error(`no batch file under ${documentId}`);
  return file;
}

/** The batch a batch file names. */
export async function batchOf(
  world: World,
  file: Artifact,
): Promise<MergeBatchRef & { batch: MergeBatch | null }> {
  const { tracking } = world.adapters;
  const { items } = await tracking.listEvents(TENANT, file.id);
  const ref = items.find((e) => e.code === MERGE_BATCH_EVENT_CODE)
    ?.data as unknown as MergeBatchRef;
  return { ...ref, batch: await tracking.getMergeBatch(TENANT, ref.mergeKey, ref.batchId) };
}

/** The translated documents of a received file. */
export async function outboundDocuments(world: World, id: string): Promise<Artifact[]> {
  const out: Artifact[] = [];
  for (const parsed of await documentsOf(world, id))
    out.push(...(await documentsOf(world, parsed.id)));
  return out;
}

/** The outbound files the deliver jobs name, with their content. */
export async function deliveredFiles(world: World, jobs: readonly DocumentJob[]) {
  const files: { artifact: Artifact; text: string }[] = [];
  for (const job of jobs) {
    const artifact = await world.adapters.tracking.getArtifact(TENANT, job.artifactId);
    if (artifact === null) throw new Error(`missing file ${job.artifactId}`);
    files.push({ artifact, text: await readObject(world, artifact.blob?.key ?? '') });
  }
  return files;
}

/** Segments of an X12 interchange written with `X12_SETTINGS`. */
export const segments = (text: string): string[][] =>
  text
    .split('~')
    .filter((s) => s !== '')
    .map((s) => s.split('*'));
