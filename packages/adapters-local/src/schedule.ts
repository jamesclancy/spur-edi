import { jobMessageSchema, SpurError } from '@spur/domain';
import type { Job, JobQueue, QueueName, ScheduleStore } from '@spur/ports';
import cron, { type ScheduledTask } from 'node-cron';
import { z } from 'zod';
import { errorSummary, type Logger, silentLogger } from './logger.ts';

export interface ScheduleEntry {
  id: string;
  cron: string;
  timezone: string;
  target: Job;
}

const isTimeZone = (tz: string): boolean => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

const entrySchema = z.strictObject({
  id: z.string().min(1).max(200),
  cron: z.string().refine((c) => cron.validate(c), 'Invalid cron expression'),
  timezone: z.string().refine(isTimeZone, 'Unknown IANA time zone'),
  target: jobMessageSchema,
});

function parseEntry(id: string, expression: string, timezone: string, target: Job): ScheduleEntry {
  const parsed = entrySchema.safeParse({ id, cron: expression, timezone, target });
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', `Invalid schedule: ${z.prettifyError(parsed.error)}`, {
      details: { id },
    });
  }
  return parsed.data;
}

/** Stores schedules without running them; for unit tests. */
export class MemoryScheduleStore implements ScheduleStore {
  readonly #entries = new Map<string, ScheduleEntry>();

  async upsert(id: string, expression: string, timezone: string, target: Job): Promise<void> {
    this.#entries.set(id, parseEntry(id, expression, timezone, target));
  }

  async remove(id: string): Promise<void> {
    this.#entries.delete(id);
  }

  list(): ScheduleEntry[] {
    return [...this.#entries.values()].map((e) => structuredClone(e));
  }
}

export interface CronScheduleStoreOptions {
  queue: JobQueue;
  /** Queue the target job goes to at each tick. Default `ingest` (a poll starts a run, section 8). */
  queueName?: QueueName;
  logger?: Logger;
}

/** Runs schedules with node-cron inside the worker process (section 4 Scheduler row). */
export class CronScheduleStore implements ScheduleStore {
  readonly #tasks = new Map<string, { entry: ScheduleEntry; task: ScheduledTask }>();
  readonly #queue: JobQueue;
  readonly #queueName: QueueName;
  readonly #logger: Logger;

  constructor(options: CronScheduleStoreOptions) {
    this.#queue = options.queue;
    this.#queueName = options.queueName ?? 'ingest';
    this.#logger = options.logger ?? silentLogger;
  }

  async upsert(id: string, expression: string, timezone: string, target: Job): Promise<void> {
    const entry = parseEntry(id, expression, timezone, target);
    await this.remove(id);
    const task = cron.schedule(entry.cron, () => this.#fire(entry), {
      name: `spur-${id}`,
      timezone: entry.timezone,
      noOverlap: true,
    });
    this.#tasks.set(id, { entry, task });
  }

  async remove(id: string): Promise<void> {
    const existing = this.#tasks.get(id);
    if (existing === undefined) return;
    this.#tasks.delete(id);
    await existing.task.destroy();
  }

  list(): ScheduleEntry[] {
    return [...this.#tasks.values()].map(({ entry }) => structuredClone(entry));
  }

  /** The next tick of a schedule, or null if unknown. */
  nextRun(id: string): Date | null {
    return this.#tasks.get(id)?.task.getNextRun() ?? null;
  }

  /** Stops every schedule; call at process shutdown. */
  async close(): Promise<void> {
    await Promise.all([...this.#tasks.keys()].map((id) => this.remove(id)));
  }

  async #fire(entry: ScheduleEntry): Promise<void> {
    try {
      await this.#queue.send(this.#queueName, [entry.target]);
      this.#logger.info('schedule.fired', { scheduleId: entry.id, queue: this.#queueName });
    } catch (error) {
      this.#logger.error('schedule.send_failed', {
        scheduleId: entry.id,
        error: errorSummary(error),
      });
    }
  }
}
