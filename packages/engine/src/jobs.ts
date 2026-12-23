import type { Job, JobQueue, MaxJobBatch, QueueName } from '@spur/ports';

/** Largest batch per send call (REQ-ENG-009). */
export const MAX_JOB_BATCH: MaxJobBatch = 10;

/** Sends jobs in batches of at most 10, in order; never one call per document (REQ-ENG-009). */
export async function sendJobs(
  transport: JobQueue,
  queue: QueueName,
  jobs: readonly Job[],
  opts?: { delaySeconds?: number },
): Promise<void> {
  for (let start = 0; start < jobs.length; start += MAX_JOB_BATCH) {
    await transport.send(queue, jobs.slice(start, start + MAX_JOB_BATCH), opts);
  }
}
