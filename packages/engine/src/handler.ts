import { createHash } from 'node:crypto';
import { createSnapshotLoader, type SnapshotLoader } from '@spur/config-compiler';
import {
  childId,
  type DocumentJob,
  documentJobSchema,
  isSpurError,
  SpurError,
  type Stage,
} from '@spur/domain';
import type { Artifact, ArtifactError, JobHandler, QueueName, ReceivedJob } from '@spur/ports';
import { type CommitInput, commitStage, isCounterConflict, requeueStage } from './commit.ts';
import { sendJobs } from './jobs.ts';
import {
  fileLimitsOf,
  hasLargePath,
  isAboveLambdaCap,
  leaseSecondsOf,
  mayBeLarge,
} from './large.ts';
import { correlationOf, errorFields, type LogSink, withCorrelation } from './logging.ts';
import { createMetrics, type Metrics } from './metrics.ts';
import { MAX_DETAILS_BYTES } from './parse/issues.ts';
import { DEFAULT_LARGE_ATTEMPT_LIMIT } from './receive/limits.ts';
import { checkRun } from './runs/complete.ts';
import { childTrace } from './trace.ts';
import type { EngineDeps, StageDefinition } from './types.ts';

/** REQ-ENG-003. */
export const LEASE_SECONDS = 300;

/**
 * A stage that fails on this receive of its message is not retried again. It is below the queues'
 * `maxReceiveCount` of 5, so the artifact is `error` before the message could reach the DLQ.
 */
export const ATTEMPT_LIMIT = 4;

/**
 * Free re-sends of a job whose side-effect commit lost a counter `CONFLICT`, counted in the job's
 * `attempt` (Q-273, Q-303 point 3). From this attempt on such a conflict uses up receives.
 */
export const COUNTER_CONFLICT_RESENDS = 20;

/** Longest spread delay of a free re-send, in seconds (Q-303 point 2). */
const MAX_RESEND_DELAY_SECONDS = 10;

/**
 * The delay of the free re-send that becomes `attempt`: 1 to 10 whole seconds from a hash of the
 * artifact id and the attempt, so the chunk jobs of one file spread and a test can repeat it.
 */
export function counterConflictDelay(artifactId: string, attempt: number): number {
  const digest = createHash('sha256').update(`${artifactId}|${attempt}`).digest();
  return (digest.readUInt32BE(0) % MAX_RESEND_DELAY_SECONDS) + 1;
}

/** Whether the transport deletes the message or delivers it again. */
type Verdict = 'ack' | 'fail';

/** The handler of one queue that serves one stage. */
export function defineStageHandler(definition: StageDefinition, deps: EngineDeps): JobHandler {
  return createQueueHandler(definition.queue, [definition], deps);
}

/**
 * The handler of one queue: picks the definition by the job's stage and returns the message ids
 * that failed (REQ-ENG-009). Jobs of a stage nobody serves fail, so they end in the DLQ and are
 * not lost. Messages run one after the other; a failure never affects the rest of the batch.
 */
export function createQueueHandler(
  queue: QueueName,
  definitions: readonly StageDefinition[],
  deps: EngineDeps,
): JobHandler {
  const stages = new Map<Stage, StageDefinition>();
  for (const definition of definitions) {
    if (definition.queue !== queue || stages.has(definition.stage)) {
      throw new SpurError('CONFIG_INVALID', 'Stage registered twice or on another queue', {
        details: { queue, stage: definition.stage },
      });
    }
    stages.set(definition.stage, definition);
  }
  const snapshots = createSnapshotLoader(deps.adapters.configSnapshots);

  return async (batch) => {
    const failed: string[] = [];
    for (const received of batch) {
      if ((await handleMessage(received, queue, stages, snapshots, deps)) === 'fail') {
        failed.push(received.messageId);
      }
    }
    return failed;
  };
}

async function handleMessage(
  received: ReceivedJob,
  queue: QueueName,
  stages: ReadonlyMap<Stage, StageDefinition>,
  snapshots: SnapshotLoader,
  deps: EngineDeps,
): Promise<Verdict> {
  const { messageId, receiveCount } = received;
  const log = withCorrelation(deps.log, correlationOf(received.job));
  const parsed = documentJobSchema.safeParse(received.job);
  if (!parsed.success) {
    // Issue codes and schema paths only: values and unknown key names come from the message.
    const issues = parsed.error.issues.map((i) => ({ code: i.code, path: i.path.join('.') }));
    log.error('job.invalid', { queue, messageId, issues });
    return 'ack';
  }
  const job = parsed.data;
  const definition = stages.get(job.stage);
  if (definition === undefined) {
    log.error('job.no_handler', { queue, messageId, code: 'INTERNAL' });
    return 'fail';
  }
  if (mayBeLarge(queue, job.stage, job.chunk !== undefined)) {
    const passed = await passToLarge(job, deps, log, { queue, messageId });
    if (passed !== undefined) return passed;
  }

  let artifact: Artifact | null;
  try {
    // CR-048: a `large` take counts the attempt, since every task gets a fresh message (Q-800).
    artifact = await deps.adapters.tracking.takeLease(
      job.tenantId,
      job.artifactId,
      { stage: definition.stage, ...(queue === 'large' ? { countAttempt: true } : {}) },
      leaseSecondsOf(queue, LEASE_SECONDS, deps),
    );
  } catch (error) {
    log.error('job.lease_failed', { queue, messageId, ...errorFields(error) });
    return 'fail';
  }
  if (artifact === null) {
    // The lease is per artifact, so every chunk has an artifact of its own (Q-259).
    log.info('job.duplicate', {
      queue,
      messageId,
      ...(job.chunk === undefined ? {} : { chunkIndex: job.chunk.index }),
    });
    return checkRunOf(deps, job, log);
  }
  const attempts = queue === 'large' ? largeAttemptsOf(artifact, deps) : undefined;
  const run = { definition, job, artifact, receiveCount, attempts, snapshots, log, deps };
  const verdict =
    attempts !== undefined && artifact.attempt > attempts.limit
      ? await failSpent(run)
      : await runStage(run);
  return verdict === 'ack' ? checkRunOf(deps, job, log, artifact.runId) : verdict;
}

/**
 * CR-044: a retry, a resend, the queued sweep or the envelope step sends the job of a file above
 * the Lambda cap to `process` or `deliver`; it moves on to `large` without a lease, so nothing on
 * the artifact changes. Undefined when the job stays here.
 */
async function passToLarge(
  job: DocumentJob,
  deps: EngineDeps,
  log: LogSink,
  fields: { queue: QueueName; messageId: string },
): Promise<Verdict | undefined> {
  const limits = fileLimitsOf(deps);
  if (!hasLargePath(limits)) return undefined;
  try {
    const artifact = await deps.adapters.tracking.getArtifact(job.tenantId, job.artifactId);
    if (!isAboveLambdaCap(artifact, limits, deps.adapters.clock.now())) return undefined;
    await sendJobs(deps.adapters.queue, 'large', [job]);
    log.info('job.to_large', { ...fields, bytes: artifact?.blob?.length });
    return 'ack';
  } catch (error) {
    log.error('job.to_large_failed', { ...fields, ...errorFields(error) });
    return 'fail';
  }
}

/**
 * The completion check of CR-031, before the message is acknowledged. A worker that dies here, or a
 * check that fails, gets the message again: it then finds no lease and repeats the check.
 */
async function checkRunOf(
  deps: EngineDeps,
  { tenantId, artifactId }: DocumentJob,
  log: LogSink,
  leasedRunId?: string,
): Promise<Verdict> {
  try {
    const { tracking } = deps.adapters;
    const runId = leasedRunId ?? (await tracking.getArtifact(tenantId, artifactId))?.runId;
    if (runId !== undefined) await checkRun(deps, tenantId, runId);
    return 'ack';
  } catch (error) {
    log.error('run.check_failed', errorFields(error));
    return 'fail';
  }
}

/** The count and limit of a `large` job's attempts (CR-048). */
interface LargeAttempts {
  limit: number;
  /** This is the last attempt the limit allows. */
  last: boolean;
}

function largeAttemptsOf(artifact: Artifact, deps: EngineDeps): LargeAttempts {
  const limit = deps.largeAttemptLimit ?? DEFAULT_LARGE_ATTEMPT_LIMIT;
  return { limit, last: artifact.attempt >= limit };
}

/** Whether this run may not be retried again: the receive count or the large attempt count. */
const isLastAttempt = ({ receiveCount, attempts }: StageRun): boolean =>
  receiveCount >= ATTEMPT_LIMIT || attempts?.last === true;

/**
 * CR-048: earlier `large` tasks of this job used up every attempt without settling (out of memory,
 * the task timeout, a crash), so the stage is not run again and the file fails.
 */
async function failSpent(run: StageRun): Promise<Verdict> {
  const { definition, job, artifact, log, deps, attempts } = run;
  const { adapters } = deps;
  const trace = childTrace(job.traceparent);
  const commit: CommitInput = { adapters, artifact, job, trace, log, queue: definition.queue };
  const metrics = createMetrics(deps.metrics, adapters.clock, { Stage: job.stage });
  const spent = artifact.attempt - 1;
  const error = new SpurError('INTERNAL', 'The large-file job used up its attempts', {
    details: { attempts: spent },
  });
  try {
    await commitStage(commit, { status: 'error', error: toArtifactError(error) });
  } catch (settleError) {
    if (isSpurError(settleError) && settleError.code === 'CONFLICT') {
      log.warn('stage.lease_lost', { attempts: spent });
      return 'ack';
    }
    log.error('stage.unsettled', { attempts: spent, settle: errorFields(settleError) });
    return 'fail';
  }
  metrics.emit('Errors', 1, { Code: error.code });
  log.error('stage.attempts_spent', { code: error.code, attempts: spent, limit: attempts?.limit });
  return 'ack';
}

interface StageRun {
  definition: StageDefinition;
  job: DocumentJob;
  artifact: Artifact;
  receiveCount: number;
  /** Set for a job on the `large` queue. */
  attempts: LargeAttempts | undefined;
  snapshots: SnapshotLoader;
  log: LogSink;
  deps: EngineDeps;
}

async function runStage(run: StageRun): Promise<Verdict> {
  const { definition, job, artifact, log, deps } = run;
  const { adapters } = deps;
  const { clock } = adapters;
  const metrics = createMetrics(deps.metrics, clock, { Stage: job.stage });
  const trace = childTrace(job.traceparent);
  const commit: CommitInput = { adapters, artifact, job, trace, log, queue: definition.queue };
  const startedAt = clock.now().getTime();
  try {
    const config = await loadConfig(run);
    const outcome = await definition.run({
      job,
      artifact,
      lastAttempt: isLastAttempt(run),
      config,
      adapters,
      channels: deps.channels,
      clock,
      log,
      metrics,
      trace,
      childId: (stage, index) => childId(artifact.id, stage, index),
    });
    if ('requeue' in outcome) {
      const { delaySeconds, attempt } = outcome.requeue;
      await requeueStage(commit, outcome.requeue);
      log.info('stage.requeued', { delaySeconds, attempt });
      return 'ack';
    }
    await commitStage(commit, outcome);
    if (outcome.error !== undefined) metrics.emit('Errors', 1, { Code: outcome.error.code });
    log.info('stage.done', { status: outcome.status ?? 'ok' });
    return 'ack';
  } catch (error) {
    return await failStage(run, commit, metrics, error);
  } finally {
    metrics.emit('StageDurationMs', clock.now().getTime() - startedAt);
  }
}

/** A stage body cannot see this failure itself, so its definition is told. */
async function loadConfig({ definition, job, artifact, snapshots, log, deps }: StageRun) {
  const { adapters } = deps;
  try {
    return await snapshots.load(job.tenantId);
  } catch (error) {
    await definition.notRun?.({ artifact, adapters, clock: adapters.clock, log });
    throw error;
  }
}

/** The section 8 retry rule: release the lease for a redelivery, or end in `error`. */
async function failStage(
  run: StageRun,
  commit: CommitInput,
  metrics: Metrics,
  cause: unknown,
): Promise<Verdict> {
  const { job, artifact, receiveCount, log, deps } = run;
  const error = isSpurError(cause)
    ? cause
    : new SpurError('INTERNAL', 'Unexpected error in the stage', { cause });
  const resend = isCounterConflict(error) && job.attempt < COUNTER_CONFLICT_RESENDS;
  const retry = error.retryable && !isLastAttempt(run);
  const fields = { ...errorFields(cause), receiveCount };
  try {
    if (resend) {
      // A counter another job moved: a new message, so no receive and no attempt is used up.
      const attempt = job.attempt + 1;
      const delaySeconds = counterConflictDelay(artifact.id, attempt);
      await requeueStage(commit, { delaySeconds, attempt });
      log.info('stage.counter_conflict_resent', { attempt, delaySeconds });
      return 'ack';
    }
    if (retry) {
      // Without this the redelivery would find the lease held and be dropped as a duplicate.
      await deps.adapters.tracking.transitionStatus(job.tenantId, artifact.id, {
        from: 'processing',
        to: 'queued',
        expectVersion: artifact.version,
      });
      log.warn('stage.retry', fields);
      return 'fail';
    }
    await commitStage(commit, { status: 'error', error: toArtifactError(error) });
    metrics.emit('Errors', 1, { Code: error.code });
    log.error('stage.failed', fields);
    return 'ack';
  } catch (settleError) {
    if (isSpurError(settleError) && settleError.code === 'CONFLICT') {
      // The version moved: the flip did land, or another run took the expired lease and owns it.
      log.warn('stage.lease_lost', fields);
      return 'ack';
    }
    // The artifact stays `processing`; the stuck-lease sweep runs it again.
    log.error('stage.unsettled', { ...fields, settle: errorFields(settleError) });
    return 'fail';
  }
}

/** The error as the artifact item stores it. */
export function toArtifactError({ code, message, details }: SpurError): ArtifactError {
  if (details === undefined) return { code, message };
  let size = Number.POSITIVE_INFINITY;
  try {
    size = Buffer.byteLength(JSON.stringify(details));
  } catch {
    // Not JSON (a bigint, a cycle): omitted below.
  }
  return {
    code,
    message,
    details: size <= MAX_DETAILS_BYTES ? { ...details } : { detailsOmitted: true },
  };
}
