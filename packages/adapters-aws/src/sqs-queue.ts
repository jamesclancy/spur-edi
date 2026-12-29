import { setTimeout as sleep } from 'node:timers/promises';
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageBatchCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageBatchCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { errorSummary, type Logger, silentLogger } from '@spur/adapters-local';
import { type JobMessage, jobMessageSchema, SpurError } from '@spur/domain';
import {
  isQueueName,
  type Job,
  type JobConsumer,
  type JobHandler,
  type JobQueue,
  type MaxJobBatch,
  type QueueName,
  type ReceivedJob,
} from '@spur/ports';
import { z } from 'zod';
import { awsErrorInfo, awsFailure } from './aws-errors.ts';

export const QUEUE_NAMES: readonly QueueName[] = [
  'ingest',
  'process',
  'flush',
  'deliver',
  'large',
  'webhook',
];

const MAX_BATCH: MaxJobBatch = 10;
const delaySchema = z.int().min(0).max(900);

/**
 * The URL of each job queue. `large` (CR-044) may be absent until its infrastructure is deployed
 * (WP-709b), and `webhook` (CR-092) until WP-813 deploys it: a send to an absent queue fails with
 * CONFIG_INVALID and the consumer leaves it alone. Q-800
 */
export type QueueUrls = Readonly<
  Record<Exclude<QueueName, 'large' | 'webhook'>, string> & { large?: string; webhook?: string }
>;

/** The queues that have a URL. */
export const configuredQueues = (urls: QueueUrls): QueueName[] =>
  QUEUE_NAMES.filter((q) => urls[q] !== undefined);

function urlOf(urls: QueueUrls, queue: QueueName): string {
  const url = urls[queue];
  if (url === undefined) {
    throw new SpurError('CONFIG_INVALID', `The ${queue} queue is not configured`, {
      details: { queue },
    });
  }
  return url;
}

export interface SqsJobQueueOptions {
  client: SQSClient;
  queueUrls: QueueUrls;
}

function queueFailure(operation: string, queue: QueueName, error: unknown): SpurError {
  const { name } = awsErrorInfo(error);
  if (name === 'QueueDoesNotExist' || name === 'AWS.SimpleQueueService.NonExistentQueue') {
    return new SpurError('CONFIG_INVALID', `The ${queue} queue does not exist`, {
      details: { queue },
    });
  }
  return awsFailure('SQS', operation, error, { queue });
}

/** JobQueue on SQS or an SQS-compatible server (REQ-ENG-009). */
export class SqsJobQueue implements JobQueue {
  readonly #client: SQSClient;
  readonly #urls: QueueUrls;

  constructor(options: SqsJobQueueOptions) {
    this.#client = options.client;
    this.#urls = options.queueUrls;
  }

  /**
   * Validates every job before sending any. A failure part-way rejects although earlier messages
   * were sent; the caller's retry sends them again, which job leases absorb (at-least-once).
   */
  async send(queue: QueueName, jobs: Job[], opts: { delaySeconds?: number } = {}): Promise<void> {
    // SPEC-Q-019: caller input errors are not retryable.
    if (!isQueueName(queue)) {
      throw new SpurError('CONFIG_INVALID', 'Unknown queue', { details: { queue } });
    }
    const QueueUrl = urlOf(this.#urls, queue);
    const delay = delaySchema.safeParse(opts.delaySeconds ?? 0);
    if (!delay.success) {
      throw new SpurError('CONFIG_INVALID', 'delaySeconds must be an integer from 0 to 900', {
        details: { delaySeconds: opts.delaySeconds },
      });
    }
    const bodies = jobs.map((job, index) => {
      const parsed = jobMessageSchema.safeParse(job);
      if (parsed.success) return JSON.stringify(parsed.data);
      throw new SpurError(
        'CONFIG_INVALID',
        `Invalid job message: ${z.prettifyError(parsed.error)}`,
        { details: { queue, index } },
      );
    });
    for (let start = 0; start < bodies.length; start += MAX_BATCH) {
      await this.#sendBatch(queue, QueueUrl, bodies.slice(start, start + MAX_BATCH), delay.data);
    }
  }

  async #sendBatch(
    queue: QueueName,
    QueueUrl: string,
    bodies: string[],
    DelaySeconds: number,
  ): Promise<void> {
    let failed: { Code?: string | undefined }[];
    try {
      const out = await this.#client.send(
        new SendMessageBatchCommand({
          QueueUrl,
          Entries: bodies.map((MessageBody, i) => ({ Id: String(i), MessageBody, DelaySeconds })),
        }),
      );
      failed = out.Failed ?? [];
    } catch (error) {
      throw queueFailure('send', queue, error);
    }
    if (failed.length > 0) {
      throw new SpurError('INTERNAL', `SQS rejected ${failed.length} of ${bodies.length} jobs`, {
        details: { queue, codes: [...new Set(failed.map((f) => f.Code ?? 'unknown'))] },
      });
    }
  }
}

export interface SqsJobConsumerOptions extends SqsJobQueueOptions {
  /** Long-poll wait per receive, 1 to 20 seconds. Default 20. */
  waitTimeSeconds?: number;
  /** Pause after a failed receive. Default 1,000 ms. */
  errorBackoffMs?: number;
  logger?: Logger;
}

function parseBody(body: string | undefined): JobMessage | null {
  try {
    const parsed = jobMessageSchema.safeParse(JSON.parse(body ?? ''));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * JobConsumer that long-polls each queue, one batch at a time per queue. Failed jobs stay on the
 * queue: SQS redelivers them after the visibility timeout and its redrive policy moves them to
 * the DLQ after 5 receives (section 4).
 */
export class SqsJobConsumer implements JobConsumer {
  readonly #client: SQSClient;
  readonly #urls: QueueUrls;
  readonly #waitTimeSeconds: number;
  readonly #errorBackoffMs: number;
  readonly #logger: Logger;

  constructor(options: SqsJobConsumerOptions) {
    this.#client = options.client;
    this.#urls = options.queueUrls;
    this.#waitTimeSeconds = options.waitTimeSeconds ?? 20;
    this.#errorBackoffMs = options.errorBackoffMs ?? 1_000;
    this.#logger = options.logger ?? silentLogger;
  }

  async start(handlers: Record<QueueName, JobHandler>): Promise<() => Promise<void>> {
    const abort = new AbortController();
    const loops = configuredQueues(this.#urls).map((q) =>
      this.#consume(q, handlers[q], abort.signal),
    );
    return async () => {
      abort.abort();
      await Promise.all(loops);
    };
  }

  /** Aborting ends an idle long poll at once; a batch already received is finished first. */
  async #consume(queue: QueueName, handler: JobHandler, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const out = await this.#client.send(
          new ReceiveMessageCommand({
            QueueUrl: urlOf(this.#urls, queue),
            MaxNumberOfMessages: MAX_BATCH,
            WaitTimeSeconds: this.#waitTimeSeconds,
            MessageSystemAttributeNames: ['ApproximateReceiveCount'],
          }),
          { abortSignal: signal },
        );
        await this.#handle(queue, handler, out.Messages ?? []);
      } catch (error) {
        if (signal.aborted) return;
        this.#logger.error('queue.receive_failed', { queue, error: awsErrorInfo(error) });
        await sleep(this.#errorBackoffMs, undefined, { signal }).catch(() => undefined);
      }
    }
  }

  async #handle(queue: QueueName, handler: JobHandler, messages: Message[]): Promise<void> {
    const batch: ReceivedJob[] = [];
    const malformed: Message[] = [];
    for (const message of messages) {
      const job = parseBody(message.Body);
      if (job === null) {
        malformed.push(message);
        continue;
      }
      batch.push({
        messageId: message.MessageId ?? '',
        receiveCount: Number(message.Attributes?.ApproximateReceiveCount ?? 1),
        job,
      });
    }
    await Promise.all(malformed.map((message) => this.#reject(queue, message)));
    if (batch.length === 0) return;
    let failed: ReadonlySet<string>;
    try {
      failed = new Set(await handler(batch));
    } catch (error) {
      this.#logger.warn('queue.handler_failed', { queue, error: errorSummary(error) });
      return;
    }
    const received = new Set(batch.map((j) => j.messageId));
    await this.#delete(
      queue,
      messages.filter((m) => received.has(m.MessageId ?? '') && !failed.has(m.MessageId ?? '')),
    );
  }

  /**
   * A malformed message never reaches the handler (REQ-ENG-002) and can never succeed, so it is
   * made visible again at once and uses up its receives until the redrive policy moves it.
   */
  async #reject(queue: QueueName, message: Message): Promise<void> {
    this.#logger.error('queue.malformed_message', { queue, messageId: message.MessageId });
    try {
      await this.#client.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: urlOf(this.#urls, queue),
          ReceiptHandle: message.ReceiptHandle,
          VisibilityTimeout: 0,
        }),
      );
    } catch (error) {
      // It becomes visible again after the visibility timeout anyway.
      this.#logger.warn('queue.release_failed', { queue, error: awsErrorInfo(error) });
    }
  }

  /** A job whose delete fails is redelivered; stage leases make that harmless (REQ-ENG-003). */
  async #delete(queue: QueueName, messages: Message[]): Promise<void> {
    if (messages.length === 0) return;
    try {
      const out = await this.#client.send(
        new DeleteMessageBatchCommand({
          QueueUrl: urlOf(this.#urls, queue),
          Entries: messages.map((m, i) => ({ Id: String(i), ReceiptHandle: m.ReceiptHandle })),
        }),
      );
      const failed = out.Failed ?? [];
      if (failed.length > 0) {
        this.#logger.warn('queue.delete_failed', { queue, count: failed.length });
      }
    } catch (error) {
      this.#logger.warn('queue.delete_failed', {
        queue,
        count: messages.length,
        error: awsErrorInfo(error),
      });
    }
  }
}
