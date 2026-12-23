import type { ArtifactEvent, NewArtifactEvent, TrackingStore } from '@spur/ports';
import { z } from 'zod';
import { RETRIED_EVENT_CODE } from '../commit.ts';
import type { StageRequeue } from '../types.ts';

/** Section 8 stage 5: the wait after each failure; the file is `error` after the fifth retry. */
export const BACKOFF_MINUTES = [1, 5, 15, 60, 240] as const;

/** The queue's longest delay (SQS); longer waits are reached in steps. */
const MAX_STEP_SECONDS = 900;

/**
 * The shortest step. The job is sent before the lease is released (`requeueStage`), so a job that
 * arrived at once would be dropped as a duplicate and the file would wait for ever.
 */
const MIN_STEP_SECONDS = 30;

const retryDataSchema = z.object({
  /** Failed sends so far in this cycle. */
  failures: z.int().min(1).max(BACKOFF_MINUTES.length),
  /** The name rendered for the first send; every retry uses it again. */
  filename: z.string().min(1),
  retryAt: z.iso.datetime(),
});

export type PendingRetry = z.infer<typeof retryDataSchema>;

/**
 * The retry the file waits for, from its events. A final error, an operator retry or a receipt
 * closes a cycle, so a retried file gets the whole schedule again.
 */
export async function pendingRetry(
  tracking: Pick<TrackingStore, 'listEvents'>,
  tenantId: string,
  artifactId: string,
  receiptCode: string,
): Promise<PendingRetry | undefined> {
  let pending: PendingRetry | undefined;
  let cursor: string | undefined;
  do {
    const page = await tracking.listEvents(tenantId, artifactId, {
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const event of page.items) {
      const closes = [receiptCode, RETRIED_EVENT_CODE].includes(event.code ?? '');
      if (event.level === 'error' || closes) pending = undefined;
      else pending = retryOf(event) ?? pending;
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return pending;
}

function retryOf(event: ArtifactEvent): PendingRetry | undefined {
  if (event.level !== 'warn') return undefined;
  return retryDataSchema.safeParse(event.data).data;
}

/** The retry after failure number `failures`, or undefined when the schedule is used up. */
export function nextRetry(failures: number, filename: string, now: Date): PendingRetry | undefined {
  const minutes = BACKOFF_MINUTES[failures - 1];
  if (minutes === undefined) return undefined;
  const retryAt = new Date(now.getTime() + minutes * 60_000).toISOString();
  return { failures, filename, retryAt };
}

/** Waits for a retry: one queue delay towards its due time. */
export function waitFor(
  retry: PendingRetry,
  now: Date,
  events: NewArtifactEvent[] = [],
): StageRequeue {
  const remaining = Math.ceil((Date.parse(retry.retryAt) - now.getTime()) / 1000);
  return {
    delaySeconds: Math.min(MAX_STEP_SECONDS, Math.max(MIN_STEP_SECONDS, remaining)),
    attempt: retry.failures,
    events,
  };
}
