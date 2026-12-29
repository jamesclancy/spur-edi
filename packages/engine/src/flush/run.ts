import type { DocumentJob } from '@spur/domain';
import type { Run } from '@spur/ports';
import { runIndexOf } from '../envelope/merge.ts';
import { sendJobs } from '../jobs.ts';
import { newTraceparent } from '../trace.ts';
import type { EngineAdapters } from '../types.ts';

/**
 * The run-completion hook of WP-306b: sends a flush job for each `per-run` merge batch of a run that
 * has no work left. It runs in the completion check before `completeRun` (CR-031). Repeating it is
 * harmless: a second flush job for a file finds no lease and is dropped (REQ-ENG-003), and a file
 * that is already flushed or being flushed gets none.
 *
 * The flush stage accepts these jobs while the run is still `running`, not `open`, at a snapshot of
 * zero pending, and holds back any earlier one (WP-306c). If a job sent here is lost, the lost-flush
 * sweep (`sweepLostFlushes`) sends it again once the run has ended more than
 * `STALE_QUEUED_SECONDS` ago.
 */
export async function flushRunBatches(
  { tracking, queue }: Pick<EngineAdapters, 'tracking' | 'queue'>,
  run: Pick<Run, 'tenantId' | 'id'>,
): Promise<void> {
  const { tenantId } = run;
  const { mergeKey, batchId } = runIndexOf(run.id);
  if ((await tracking.getMergeBatch(tenantId, mergeKey, batchId)) === null) return;
  const traceparent = newTraceparent();
  const jobs: DocumentJob[] = [];
  let cursor: string | undefined;
  do {
    const page = await tracking.listMergeMembers(
      tenantId,
      mergeKey,
      batchId,
      cursor === undefined ? {} : { cursor },
    );
    for (const { artifactId } of page.items) {
      const file = await tracking.getArtifact(tenantId, artifactId);
      if (file?.status !== 'queued' || file.stage !== 'translated') continue;
      jobs.push({
        tenantId,
        artifactId,
        stage: 'translated',
        attempt: 0,
        runId: file.runId,
        traceparent,
      });
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  await sendJobs(queue, 'flush', jobs);
}
