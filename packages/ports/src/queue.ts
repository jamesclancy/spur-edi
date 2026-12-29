import type { JobMessage } from '@spur/domain';

/**
 * The four job queues of section 8, plus `large` for files above the Lambda cap (CR-044) and
 * `webhook` for event webhook deliveries (CR-092).
 */
export type QueueName = 'ingest' | 'process' | 'flush' | 'deliver' | 'large' | 'webhook';

/** A job message; its type is inferred from the domain Zod schema (REQ-ENG-002). */
export type Job = JobMessage;

/** Largest batch one send call hands to the transport (REQ-ENG-009). */
export type MaxJobBatch = 10;

/** One delivered message. `messageId` is what a handler returns to fail it. */
export interface ReceivedJob {
  messageId: string;
  /** 1 on first delivery; the message moves to the DLQ after 5 failed receives. */
  receiveCount: number;
  job: Job;
}

/**
 * Handles one batch of up to 10 jobs and resolves to the message ids that failed, so the
 * transport redelivers only those (partial batch response, REQ-ENG-009). A rejected promise
 * fails the whole batch.
 */
export type JobHandler = (batch: ReceivedJob[]) => Promise<string[]>;

export interface JobQueue {
  /** Validates every job with the domain schema, then sends in batches of at most 10. */
  send(queue: QueueName, jobs: Job[], opts?: { delaySeconds?: number }): Promise<void>; // batched
}

export interface JobConsumer {
  // local only; Lambda uses event source mappings
  /** Starts consuming; resolves to a function that stops and waits for in-flight batches. */
  start(handlers: Record<QueueName, JobHandler>): Promise<() => Promise<void>>;
}

const QUEUE_NAME_SET: ReadonlySet<string> = new Set([
  'ingest',
  'process',
  'flush',
  'deliver',
  'large',
  'webhook',
]);

export function isQueueName(value: unknown): value is QueueName {
  return typeof value === 'string' && QUEUE_NAME_SET.has(value);
}
