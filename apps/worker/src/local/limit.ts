import type { JobHandler, QueueName } from '@spur/ports';

export interface GatedHandlers {
  handlers: Record<QueueName, JobHandler>;
  /** From now on no job starts: jobs not started yet are reported failed and come back later. */
  close(): void;
}

/**
 * Runs the jobs of each batch on at most `limits[queue]` lanes at once (SPEC-Q-247: process jobs
 * hold a script session each), and stops starting jobs once closed, so a stop waits only for the
 * jobs in flight. A job reported failed is delivered again by its queue; leases make the repeat
 * harmless (REQ-ENG-003).
 */
export function gateHandlers(
  handlers: Record<QueueName, JobHandler>,
  limits: Record<QueueName, number>,
): GatedHandlers {
  let closed = false;
  const gate =
    (handler: JobHandler, limit: number): JobHandler =>
    async (batch) => {
      const failed: string[] = [];
      let next = 0;
      const lane = async (): Promise<void> => {
        for (let received = batch[next++]; received !== undefined; received = batch[next++]) {
          if (closed) {
            failed.push(received.messageId);
            continue;
          }
          try {
            failed.push(...(await handler([received])));
          } catch {
            // A rejection fails its batch (JobHandler); here the batch is this one job.
            failed.push(received.messageId);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(limit, batch.length) }, lane));
      return failed;
    };
  return {
    handlers: {
      ingest: gate(handlers.ingest, limits.ingest),
      process: gate(handlers.process, limits.process),
      flush: gate(handlers.flush, limits.flush),
      deliver: gate(handlers.deliver, limits.deliver),
      large: gate(handlers.large, limits.large),
      webhook: gate(handlers.webhook, limits.webhook),
    },
    close() {
      closed = true;
    },
  };
}
