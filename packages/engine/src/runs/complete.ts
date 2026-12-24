import { isSpurError } from '@spur/domain';
import { flushRunBatches } from '../flush/run.ts';
import type { EngineDeps } from '../types.ts';

export type RunCheckDeps = Pick<EngineDeps, 'adapters' | 'beforeRunCompletes'>;

/**
 * Completes a run that has no work left (CR-031). Call it after everything that can end the last
 * piece of work: a flip, a message that finds no lease, `sealRun`, an operator discard.
 *
 * A plain read of the counts can show a false zero, so only a snapshot decides. It is read after the
 * run, because nothing adds roots to a run that is not open. Any number of callers may run this at
 * the same time or again after a crash.
 */
export async function checkRun(
  { adapters, beforeRunCompletes }: RunCheckDeps,
  tenantId: string,
  runId: string,
): Promise<void> {
  const { tracking, clock } = adapters;
  if ((await tracking.getRunCounts(tenantId, runId)).pending !== 0) return;
  const run = await tracking.getRun(tenantId, runId);
  if (run === null || run.status !== 'running' || run.open === true) return;
  const counts = await tracking.getRunCounts(tenantId, runId, { snapshot: true });
  if (counts.pending !== 0) return;
  // The run's `per-run` merge batches go before the run completes, so a check that dies in between
  // is repeated and sends them again (CR-031).
  await flushRunBatches(adapters, run);
  await beforeRunCompletes?.(adapters, run);
  try {
    await tracking.completeRun(tenantId, runId, {
      status: counts.error > 0 ? 'error' : 'ok',
      endedAt: clock.now().toISOString(),
    });
  } catch (error) {
    // Another check completed the run first.
    if (!isSpurError(error) || error.code !== 'CONFLICT') throw error;
  }
}
