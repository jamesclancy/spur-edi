import { type ErrorCode, isSpurError, newId, type RunTrigger, SpurError } from '@spur/domain';
import type { Artifact, Job, QueueName, Run } from '@spur/ports';
import { MAX_JOB_BATCH, sendJobs } from '../jobs.ts';
import { errorFields } from '../logging.ts';
import { checkRun } from './complete.ts';
import { createRun, currentRun, idsInput, parseArgument, type RunContext } from './deps.ts';

/** Why one item of a bulk action was left out. */
export interface ItemProblem {
  /** Position in the caller's list (REQ-API-004). */
  index: number;
  id: string;
  code: ErrorCode;
  message: string;
}

export interface BulkRun {
  run: Run;
  /** In list order. The items without a problem were started. */
  problems: ItemProblem[];
}

/** A root artifact of the run, `queued` and counted, whose job is not sent yet. */
export interface StartedRoot {
  queue: QueueName;
  job: Job;
  /** The writes that must be done before the job goes out. */
  prepare(): Promise<void>;
  /** Takes the root out of the run when `prepare` or the send failed. */
  undo(): Promise<void>;
}

type StartItem = (artifact: Artifact, run: Run) => Promise<StartedRoot>;

/**
 * Starts one root artifact per id under one run (section 8 "Run modes"). The run stays open until
 * every root exists, so the first to finish cannot complete it (CR-031). A failed item is reported
 * and the others go on. An id that is listed twice counts once.
 */
export async function bulkRun(
  context: RunContext,
  tenantId: string,
  trigger: RunTrigger,
  ids: readonly string[],
  start: StartItem,
): Promise<BulkRun> {
  const { adapters, log } = context.deps;
  const { tracking, clock, queue } = adapters;
  const valid = parseArgument(idsInput, ids, 'artifact ids');
  const items = valid
    .map((id, index) => ({ id, index }))
    .filter(({ id, index }) => valid.indexOf(id) === index);
  const run = await createRun(context, tenantId, { id: newId(clock), trigger, open: true });

  const problems: ItemProblem[] = [];
  const report = ({ id, index }: { id: string; index: number }, cause: unknown): void => {
    log.warn('run.item_failed', { tenantId, runId: run.id, artifactId: id, ...errorFields(cause) });
    // The message of an unknown error can carry payload text.
    const known = isSpurError(cause);
    problems.push({
      index,
      id,
      code: known ? cause.code : 'INTERNAL',
      message: known ? cause.message : 'The item could not be started',
    });
  };
  const undo = async (id: string, root: StartedRoot): Promise<void> => {
    try {
      await root.undo();
    } catch (cause) {
      log.error('run.undo_failed', {
        tenantId,
        runId: run.id,
        artifactId: id,
        ...errorFields(cause),
      });
    }
  };

  for (let at = 0; at < items.length; at += MAX_JOB_BATCH) {
    const started = await Promise.all(
      items.slice(at, at + MAX_JOB_BATCH).map(async (item) => {
        let root: StartedRoot | undefined;
        try {
          const artifact = await tracking.getArtifact(tenantId, item.id);
          if (artifact === null) throw new SpurError('NOT_FOUND', 'No artifact has this id');
          root = await start(artifact, run);
          await root.prepare();
          return [{ item, root }];
        } catch (cause) {
          if (root !== undefined) await undo(item.id, root);
          report(item, cause);
          return [];
        }
      }),
    );
    const byQueue = Map.groupBy(started.flat(), ({ root }) => root.queue);
    for (const [name, roots] of byQueue) {
      try {
        const jobs = roots.map(({ root }) => root.job);
        await sendJobs(queue, name, jobs);
      } catch (cause) {
        for (const { item, root } of roots) {
          await undo(item.id, root);
          report(item, cause);
        }
      }
    }
  }

  await tracking.sealRun(tenantId, run.id);
  await checkRun(context.deps, tenantId, run.id);
  return {
    run: await currentRun(context, run),
    problems: problems.sort((a, b) => a.index - b.index),
  };
}

/** A new `queued` root that did not start: nothing will run it, so it leaves the run. */
export const discardRoot =
  ({ deps: { adapters } }: RunContext, tenantId: string, id: string) =>
  async (): Promise<void> => {
    await adapters.tracking.transitionStatus(tenantId, id, { from: 'queued', to: 'discarded' });
  };
