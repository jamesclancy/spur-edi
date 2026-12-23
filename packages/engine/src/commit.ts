import { assertTransition, isSpurError, type JobMessage, SpurError } from '@spur/domain';
import type { Artifact, Job, NewArtifactEvent, QueueName, StageResult } from '@spur/ports';
import { sendJobs } from './jobs.ts';
import { errorFields, type LogSink } from './logging.ts';
import type { TraceContext } from './trace.ts';
import type { EngineAdapters, PayloadWrite, StageOutcome, StageRequeue } from './types.ts';

export interface CommitInput {
  adapters: EngineAdapters;
  /** The artifact as `takeLease` returned it; its version guards the flip. */
  artifact: Artifact;
  job: JobMessage;
  trace: TraceContext;
  log: LogSink;
  /** The queue the job came from. */
  queue: QueueName;
}

/**
 * Commits a stage outcome in the REQ-ENG-005 order as amended by Q-257: payload objects, child
 * items and links, side effects, next jobs, then the leased artifact's conditional flip. Every
 * step may be repeated, so a crash anywhere is repaired by running the job again.
 *
 * Events follow the flip: only the run that won the flip appends them, so they never repeat. A
 * crash or a failed append right after the flip loses them; the artifact keeps its status and error.
 */
export async function commitStage(input: CommitInput, outcome: StageOutcome): Promise<void> {
  const { adapters, artifact, log } = input;
  const { tenantId, id } = artifact;
  const result = stageResult(artifact, outcome);

  const children = outcome.children ?? [];
  const owners = new Set([id, ...children.flatMap((c) => c.artifacts.map((a) => a.id))]);
  for (const payload of outcome.payloads ?? []) {
    await putOnce(adapters, tenantId, payload, owners);
  }
  for (const { parentId, artifacts } of children) {
    if (artifacts.length > 0) {
      await adapters.tracking.writeChildren(tenantId, parentId ?? id, artifacts);
    }
  }
  for (const { artifactId, effects } of outcome.sideEffects ?? []) {
    await adapters.tracking.commitSideEffects(tenantId, artifactId ?? id, effects);
  }
  await sendNextJobs(input, outcome);
  await adapters.tracking.completeStage(tenantId, id, result);

  const events = stageEvents(adapters.clock.now().toISOString(), result, outcome);
  if (events.length === 0) return;
  try {
    await adapters.tracking.appendEvents(tenantId, id, events);
  } catch (error) {
    // The stage is committed, so failing the message would repair nothing.
    log.error('stage.events_lost', { ...errorFields(error), count: events.length });
  }
}

/**
 * Ends a run without an outcome: records its events, sends the artifact's job again with a delay,
 * then releases the lease. A crash before the release leaves the artifact `processing`, so the
 * stuck-lease sweep runs it again; releasing first could leave it `queued` with no job.
 */
export async function requeueStage(input: CommitInput, requeue: StageRequeue): Promise<void> {
  const { adapters, artifact, job } = input;
  const { tenantId, id, version } = artifact;
  const { delaySeconds, attempt, events = [] } = requeue;
  if (events.length > 0) await adapters.tracking.appendEvents(tenantId, id, events);
  await sendNextJobs(input, {
    jobs: [{ queue: input.queue, artifactId: id, stage: job.stage, attempt, delaySeconds }],
  });
  await adapters.tracking.transitionStatus(tenantId, id, {
    from: 'processing',
    to: 'queued',
    expectVersion: version,
  });
}

/** Checks the move against the state machine before anything is written (REQ-ENG-001). */
function stageResult(artifact: Artifact, outcome: StageOutcome): StageResult {
  const status = outcome.status ?? 'ok';
  assertTransition(artifact.status, status);
  if ((status === 'error') !== (outcome.error !== undefined)) {
    throw new SpurError(
      'INTERNAL',
      'A stage outcome has an error exactly when its status is error',
    );
  }
  return {
    status,
    expectVersion: artifact.version,
    ...(outcome.stage === undefined ? {} : { stage: outcome.stage }),
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
    ...(outcome.fields === undefined ? {} : { fields: outcome.fields }),
  };
}

function stageEvents(at: string, result: StageResult, outcome: StageOutcome): NewArtifactEvent[] {
  const events = [...(outcome.events ?? [])];
  if (result.error !== undefined) {
    const { code, message } = result.error;
    events.push({ at, level: 'error', code, message });
  }
  return events;
}

/**
 * Writes an object, or keeps the stored one when an earlier run of this job wrote it (Q-257):
 * children may already point into it. Only a key that names an artifact of this commit counts as
 * the job's own; a CONFLICT on any other key is a real one.
 *
 * SPEC-Q-261: the stored bytes are not compared with the new ones. When a moved counter fails the
 * side effects and the job is retried, the object keeps the old number and the stage still ends `ok`.
 */
export async function putOnce(
  adapters: EngineAdapters,
  tenantId: string,
  { key, body, meta }: PayloadWrite,
  owners: ReadonlySet<string>,
): Promise<void> {
  try {
    await adapters.blobs.put(key, body, { ...meta, tenantId });
  } catch (error) {
    const own =
      owners.has(meta.artifactId) &&
      key.startsWith(`t/${tenantId}/`) &&
      key.split('/').includes(meta.artifactId);
    if (!own || !isSpurError(error) || error.code !== 'CONFLICT') throw error;
  }
}

async function sendNextJobs(
  { adapters, job, trace }: CommitInput,
  outcome: StageOutcome,
): Promise<void> {
  const groups = new Map<string, { queue: QueueName; delaySeconds: number; jobs: Job[] }>();
  for (const next of outcome.jobs ?? []) {
    const { queue, delaySeconds = 0 } = next;
    const key = `${queue}|${delaySeconds}`;
    const group = groups.get(key) ?? { queue, delaySeconds, jobs: [] };
    group.jobs.push({
      tenantId: job.tenantId,
      artifactId: next.artifactId,
      stage: next.stage,
      attempt: next.attempt ?? 0,
      runId: job.runId,
      traceparent: trace.traceparent,
      ...(next.chunk === undefined ? {} : { chunk: next.chunk }),
    });
    groups.set(key, group);
  }
  for (const { queue, delaySeconds, jobs } of groups.values()) {
    await sendJobs(adapters.queue, queue, jobs, delaySeconds === 0 ? undefined : { delaySeconds });
  }
}
