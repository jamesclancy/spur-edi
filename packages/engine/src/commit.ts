import { assertTransition, isSpurError, type JobMessage, SpurError } from '@spur/domain';
import type { Artifact, Job, NewArtifactEvent, QueueName, StageResult } from '@spur/ports';
import { commitAckResult } from './acks/match.ts';
import { commitMerges } from './envelope/merge.ts';
import { sendJobs } from './jobs.ts';
import { errorFields, type LogSink } from './logging.ts';
import type { TraceContext } from './trace.ts';
import type {
  ChildResult,
  EngineAdapters,
  PayloadWrite,
  StageOutcome,
  StageRequeue,
} from './types.ts';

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
 * Commits a stage outcome in the REQ-ENG-005 order as amended by Q-257 and Q-261: side effects,
 * payload objects, child items and links, settled children, merge members, acknowledgement results
 * (CR-034), next jobs, then the leased artifact's conditional flip. Every step may be repeated,
 * so a crash anywhere is repaired by running the job again. A counter that another job moved
 * fails the first step, before anything is stored.
 *
 * Events follow the flip: only the run that won the flip appends them, so they never repeat. A
 * crash or a failed append right after the flip loses them; the artifact keeps its status and error.
 */
export async function commitStage(input: CommitInput, outcome: StageOutcome): Promise<void> {
  const { adapters, artifact, log } = input;
  const { tenantId, id } = artifact;
  const result = stageResult(artifact, outcome);

  for (const { artifactId, effects } of outcome.sideEffects ?? []) {
    await adapters.tracking.commitSideEffects(tenantId, artifactId ?? id, effects);
  }
  const children = outcome.children ?? [];
  // A chunk job's objects carry the id of the file its artifact is a chunk of (Q-259).
  const owners = new Set([
    id,
    ...artifact.parentIds,
    ...children.flatMap((c) => c.artifacts.map((a) => a.id)),
  ]);
  for (const payload of outcome.payloads ?? []) {
    await putOnce(adapters, tenantId, payload, owners);
  }
  // The run is the one stored on the artifact: a job sent before a retry names the old one (CR-031).
  const groups = children
    .filter(({ artifacts }) => artifacts.length > 0)
    .map(({ parentId, artifacts }) => ({
      parentId: parentId ?? id,
      children: artifacts.map((a) => ({ ...a, runId: artifact.runId })),
    }));
  if (groups.length > 0) await adapters.tracking.writeChildGroups(tenantId, groups);
  const childResults = outcome.childResults ?? [];
  for (let start = 0; start < childResults.length; start += CHILD_RESULT_BATCH) {
    const batch = childResults.slice(start, start + CHILD_RESULT_BATCH);
    await Promise.all(batch.map((child) => settleChild(input, child)));
  }
  if ((outcome.merges ?? []).length > 0) await commitMerges(input, outcome.merges ?? []);
  for (const result of outcome.ackResults ?? []) await commitAckResult(input, result);
  await sendNextJobs(input, outcome);
  await adapters.tracking.completeStage(tenantId, id, result);

  const events = stageEvents(adapters.clock.now().toISOString(), result, outcome);
  for (const { artifactId, events: own } of [
    { artifactId: id, events },
    ...(outcome.otherEvents ?? []),
  ]) {
    if (own.length === 0) continue;
    try {
      await adapters.tracking.appendEvents(tenantId, artifactId, own);
    } catch (error) {
      // The stage is committed, so failing the message would repair nothing.
      log.error('stage.events_lost', { ...errorFields(error), count: own.length });
    }
  }
}

/** Children settled at the same time. */
const CHILD_RESULT_BATCH = 25;

/** Code of the event that holds the reason of a `ctx.skip()`. */
export const SKIPPED_EVENT_CODE = 'SKIPPED';

/** Code of the event an operator retry leaves, with the run the artifact came from (CR-031). */
export const RETRIED_EVENT_CODE = 'RETRIED';

/**
 * Puts a new child in `error` or `discarded`. The status table allows both only from `processing`,
 * so the child goes through a lease like any stage. A child an earlier run already settled stays
 * as it is.
 */
async function settleChild(
  { adapters: { tracking, clock }, artifact: { tenantId }, log }: CommitInput,
  child: ChildResult,
): Promise<void> {
  const { artifactId, stage } = child;
  // The shortest lease: a run that dies before the next write must not block the re-run.
  const leased = await tracking.takeLease(tenantId, artifactId, { stage }, 1);
  if (leased === null) {
    const found = await tracking.getArtifact(tenantId, artifactId);
    if (found?.status === 'processing') {
      throw new SpurError('CONFLICT', 'A child is still leased by an earlier run');
    }
    return;
  }
  await tracking.completeStage(tenantId, artifactId, {
    expectVersion: leased.version,
    ...(child.status === 'error'
      ? { status: 'error', error: child.error }
      : { status: 'discarded' }),
  });
  const event: Omit<NewArtifactEvent, 'at'> =
    child.status === 'error'
      ? { level: 'error', code: child.error.code, message: child.error.message }
      : { level: 'info', code: SKIPPED_EVENT_CODE, message: child.reason };
  try {
    const at = clock.now().toISOString();
    await tracking.appendEvents(tenantId, artifactId, [{ at, ...event }]);
  } catch (cause) {
    log.error('stage.events_lost', { ...errorFields(cause), count: 1 });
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
 * children may already point into it. Only a key that names an artifact of this commit, or a parent
 * of the leased one, counts as the job's own; a CONFLICT on any other key is a real one.
 *
 * SPEC-Q-272: the stored bytes are not compared with the new ones. Counters are safe: side effects
 * are committed before the first put, so a re-run reads its own allocations back and computes the
 * same numbers (Q-261). State is not: a re-run reads what the first run wrote, so its bytes can
 * differ, and children it creates then point at wrong offsets of the stored object. Nothing
 * reports that.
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
  { adapters, artifact, trace }: CommitInput,
  outcome: StageOutcome,
): Promise<void> {
  const groups = new Map<string, { queue: QueueName; delaySeconds: number; jobs: Job[] }>();
  for (const next of outcome.jobs ?? []) {
    const { queue, delaySeconds = 0 } = next;
    const key = `${queue}|${delaySeconds}`;
    const group = groups.get(key) ?? { queue, delaySeconds, jobs: [] };
    group.jobs.push({
      tenantId: artifact.tenantId,
      artifactId: next.artifactId,
      stage: next.stage,
      attempt: next.attempt ?? 0,
      runId: artifact.runId,
      traceparent: trace.traceparent,
      ...(next.chunk === undefined ? {} : { chunk: next.chunk }),
    });
    groups.set(key, group);
  }
  for (const { queue, delaySeconds, jobs } of groups.values()) {
    await sendJobs(adapters.queue, queue, jobs, delaySeconds === 0 ? undefined : { delaySeconds });
  }
}
