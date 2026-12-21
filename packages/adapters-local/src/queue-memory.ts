import { randomUUID } from 'node:crypto';
import { type JobMessage, jobMessageSchema, SpurError } from '@spur/domain';
import {
  type Clock,
  isQueueName,
  type Job,
  type JobConsumer,
  type JobHandler,
  type JobQueue,
  type QueueName,
  type ReceivedJob,
} from '@spur/ports';
import { z } from 'zod';
import { SystemClock } from './clock.ts';
import { errorSummary, type Logger, silentLogger } from './logger.ts';

/** Section 4 AWS topology rules, reproduced locally. */
export const MAX_BATCH = 10;
export const MAX_RECEIVES = 5;
export const MAX_DELAY_SECONDS = 900;

export interface MemoryJobQueueOptions {
  clock?: Clock;
  logger?: Logger;
  /** Seconds a received message stays hidden before redelivery. Default 30. */
  visibilityTimeoutSeconds?: number;
  /** Real-time polling interval of the consumer loop. Default 10 ms. */
  pollIntervalMs?: number;
}

interface Message {
  id: string;
  body: string;
  visibleAt: number;
  receiveCount: number;
}

const QUEUES: readonly QueueName[] = ['ingest', 'process', 'flush', 'deliver'];
const delaySchema = z.int().min(0).max(MAX_DELAY_SECONDS);

/**
 * In-memory JobQueue and JobConsumer with SQS semantics: batches of at most 10, delays,
 * visibility timeout, partial batch failures and a DLQ after 5 receives. Messages are
 * serialized on send and validated again on receive (REQ-ENG-002).
 */
export class MemoryJobQueue implements JobQueue, JobConsumer {
  readonly visibilityTimeoutSeconds: number;
  readonly #clock: Clock;
  readonly #logger: Logger;
  readonly #pollIntervalMs: number;
  readonly #queues = new Map<QueueName, Message[]>(QUEUES.map((q) => [q, []]));
  readonly #dead = new Map<QueueName, string[]>(QUEUES.map((q) => [q, []]));

  constructor(options: MemoryJobQueueOptions = {}) {
    this.#clock = options.clock ?? new SystemClock();
    this.#logger = options.logger ?? silentLogger;
    this.visibilityTimeoutSeconds = options.visibilityTimeoutSeconds ?? 30;
    this.#pollIntervalMs = options.pollIntervalMs ?? 10;
  }

  async send(queue: QueueName, jobs: Job[], opts: { delaySeconds?: number } = {}): Promise<void> {
    this.#assertQueue(queue);
    const delay = delaySchema.safeParse(opts.delaySeconds ?? 0);
    if (!delay.success) {
      // SPEC-Q-019: caller input errors are not retryable.
      throw new SpurError(
        'CONFIG_INVALID',
        `delaySeconds must be an integer from 0 to ${MAX_DELAY_SECONDS}`,
        {
          details: { delaySeconds: opts.delaySeconds },
        },
      );
    }
    const bodies = jobs.map((job, index) => JSON.stringify(parseJob(job, { queue, index })));
    const visibleAt = this.#clock.now().getTime() + delay.data * 1000;
    // Sends of more than 10 jobs are split into transport batches of 10 (REQ-ENG-009).
    for (let start = 0; start < bodies.length; start += MAX_BATCH) {
      for (const body of bodies.slice(start, start + MAX_BATCH)) {
        this.#enqueue(queue, body, visibleAt);
      }
    }
  }

  /** Test hook: enqueues a raw body without validation. */
  sendRaw(queue: QueueName, body: string): void {
    this.#assertQueue(queue);
    this.#enqueue(queue, body, this.#clock.now().getTime());
  }

  /** Raw bodies moved to the queue's DLQ. */
  deadLetters(queue: QueueName): string[] {
    return [...(this.#dead.get(queue) ?? [])];
  }

  async start(handlers: Record<QueueName, JobHandler>): Promise<() => Promise<void>> {
    let running = true;
    let inFlight: Promise<void> = Promise.resolve();
    const tick = (): void => {
      if (!running) return;
      inFlight = this.pump(handlers)
        .catch((error: unknown) => {
          this.#logger.error('queue.pump_failed', { error: errorSummary(error) });
        })
        .then(() => {
          if (running) timer = setTimeout(tick, this.#pollIntervalMs);
        });
    };
    let timer = setTimeout(tick, 0);
    return async () => {
      running = false;
      clearTimeout(timer);
      await inFlight;
    };
  }

  /** Delivers at most one batch per queue to its handler. Resolves to the number delivered. */
  async pump(handlers: Record<QueueName, JobHandler>): Promise<number> {
    let delivered = 0;
    for (const queue of QUEUES) {
      delivered += await this.#pumpQueue(queue, handlers[queue]);
    }
    return delivered;
  }

  async #pumpQueue(queue: QueueName, handler: JobHandler): Promise<number> {
    const messages = this.#queues.get(queue) ?? [];
    const now = this.#clock.now().getTime();
    const batch: ReceivedJob[] = [];
    for (const message of messages.filter((m) => m.visibleAt <= now).slice(0, MAX_BATCH)) {
      message.receiveCount += 1;
      message.visibleAt = now + this.visibilityTimeoutSeconds * 1000;
      const job = tryParseBody(message.body);
      if (job === null) {
        // A malformed message never reaches the handler (REQ-ENG-002).
        this.#logger.error('queue.malformed_message', { queue, messageId: message.id });
        this.#moveToDlq(queue, message);
        continue;
      }
      batch.push({ messageId: message.id, receiveCount: message.receiveCount, job });
    }
    if (batch.length === 0) return 0;
    let failed: ReadonlySet<string>;
    try {
      failed = new Set(await handler(batch));
    } catch (error) {
      this.#logger.warn('queue.handler_failed', { queue, error: errorSummary(error) });
      failed = new Set(batch.map((j) => j.messageId));
    }
    for (const received of batch) {
      const message = messages.find((m) => m.id === received.messageId);
      if (message === undefined) continue;
      if (!failed.has(message.id)) this.#remove(queue, message);
      else if (message.receiveCount >= MAX_RECEIVES) this.#moveToDlq(queue, message);
    }
    return batch.length;
  }

  #enqueue(queue: QueueName, body: string, visibleAt: number): void {
    this.#queues.get(queue)?.push({ id: randomUUID(), body, visibleAt, receiveCount: 0 });
  }

  #remove(queue: QueueName, message: Message): void {
    const messages = this.#queues.get(queue) ?? [];
    const index = messages.indexOf(message);
    if (index >= 0) messages.splice(index, 1);
  }

  #moveToDlq(queue: QueueName, message: Message): void {
    this.#remove(queue, message);
    this.#dead.get(queue)?.push(message.body);
    this.#logger.warn('queue.dead_lettered', {
      queue,
      messageId: message.id,
      receiveCount: message.receiveCount,
    });
  }

  #assertQueue(queue: QueueName): void {
    if (!isQueueName(queue)) {
      // SPEC-Q-019
      throw new SpurError('CONFIG_INVALID', 'Unknown queue', { details: { queue } });
    }
  }
}

function parseJob(job: unknown, details: Record<string, unknown>): JobMessage {
  const parsed = jobMessageSchema.safeParse(job);
  if (!parsed.success) {
    // SPEC-Q-019
    throw new SpurError('CONFIG_INVALID', `Invalid job message: ${z.prettifyError(parsed.error)}`, {
      details,
    });
  }
  return parsed.data;
}

function tryParseBody(body: string): JobMessage | null {
  try {
    const parsed = jobMessageSchema.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
