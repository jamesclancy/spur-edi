import {
  type DocumentJob,
  type ErrorCode,
  isSpurError,
  newId,
  type RunTrigger,
  SpurError,
} from '@spur/domain';
import type { Artifact, QueueName, Run } from '@spur/ports';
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
  job: DocumentJob;
  /** The writes that must be done before the job goes out. */
  prepare(): Promise<void>;
  /** Takes the root out of the run when `prepare` or the send failed. */
  undo(): Promise<void>;
}

type StartItem = (artifact: Artifact, run: Run) => Promise<StartedRoot>;

/**
 * Starts one root artifact per id under one run (section 8 "Run modes"). A failed item is reported
 * and the others go on. An id that is listed twice counts once. Seal before sending (Q-295):
 * 1. Start: every root is read, started (moved or created `queued`, counted) and prepared, in
 *    batches of at most 10 reads. No job is sent yet, so no root can finish while the run is open.
 * 2. Seal: the run's `pending` count now holds every started root, so the first to finish cannot
 *    complete the run (CR-031).
 * 3. Send: the jobs, by queue, in batches of at most 10 (REQ-ENG-009). A batch whose send throws
 *    has its roots undone (out of `pending`) and reported; the other batches are still sent.
 * 4. Check: the completion check, once every send has been tried, so a run whose roots were all
 *    undone, or have all finished, completes.
 * A process that dies after the seal leaves `queued` roots without a job; the queued safety net
 * (CR-035) sends them once they are older than its age limit, and the last root to finish completes
 * the run. A process that dies before the seal, while roots are still being started, leaves the run
 * `running` and open (CR-031 "Limits that remain").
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

  const started: { item: { id: string; index: number }; root: StartedRoot }[] = [];
  for (let at = 0; at < items.length; at += MAX_JOB_BATCH) {
    const batch = await Promise.all(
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
    started.push(...batch.flat());
  }

  await tracking.sealRun(tenantId, run.id);

  for (const [name, roots] of Map.groupBy(started, ({ root }) => root.queue)) {
    for (let at = 0; at < roots.length; at += MAX_JOB_BATCH) {
      const batch = roots.slice(at, at + MAX_JOB_BATCH);
      try {
        await sendJobs(
          queue,
          name,
          batch.map(({ root }) => root.job),
        );
      } catch (cause) {
        for (const { item, root } of batch) {
          await undo(item.id, root);
          report(item, cause);
        }
      }
    }
  }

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
