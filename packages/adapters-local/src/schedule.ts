import { jobMessageSchema, SpurError } from '@spur/domain';
import type { Clock, Job, JobQueue, QueueName, ScheduleStore } from '@spur/ports';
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
  /**
   * The time schedules fire on. Without one, node-cron fires on wall time. With one, the store
   * reads the clock every `tickMs` and fires each schedule whose cron expression matches a clock
   * second since the last read. Only in-process callers (tests, the holdout runner) set it.
   */
  clock?: Clock;
  /** How often a clock-driven store reads the clock, in milliseconds. Default 1000. */
  tickMs?: number;
}

/**
 * The most clock seconds one tick looks back over. node-cron's `match` costs tens of microseconds,
 * so this bounds a tick's work; a bigger forward jump skips the earlier matches.
 */
// SPEC-Q-425
const MAX_LOOKBACK_SECONDS = 60;

interface TaskSlot {
  entry: ScheduleEntry;
  task: ScheduledTask;
  /** Clock-driven only: a send is in flight, so a matching second is skipped (like `noOverlap`). */
  busy: boolean;
}

/** Runs schedules with node-cron inside the worker process (section 4 Scheduler row). */
export class CronScheduleStore implements ScheduleStore {
  readonly #tasks = new Map<string, TaskSlot>();
  readonly #queue: JobQueue;
  readonly #queueName: QueueName;
  readonly #logger: Logger;
  readonly #clock: Clock | undefined;
  readonly #tickMs: number;
  #timer: ReturnType<typeof setInterval> | undefined;
  /** The last clock second (epoch seconds) a tick has covered. */
  #lastSecond: number | undefined;

  constructor(options: CronScheduleStoreOptions) {
    this.#queue = options.queue;
    this.#queueName = options.queueName ?? 'ingest';
    this.#logger = options.logger ?? silentLogger;
    this.#clock = options.clock;
    this.#tickMs = options.tickMs ?? 1000;
  }

  async upsert(id: string, expression: string, timezone: string, target: Job): Promise<void> {
    const entry = parseEntry(id, expression, timezone, target);
    await this.remove(id);
    if (this.#clock === undefined) {
      const task = cron.schedule(entry.cron, () => this.#fire(entry), {
        name: `spur-${id}`,
        timezone: entry.timezone,
        noOverlap: true,
      });
      this.#tasks.set(id, { entry, task, busy: false });
      return;
    }
    // Never started: used only to match clock seconds against the expression.
    const task = cron.createTask(entry.cron, () => undefined, {
      name: `spur-${id}`,
      timezone: entry.timezone,
    });
    this.#tasks.set(id, { entry, task, busy: false });
    this.#startTimer(this.#clock);
  }

  async remove(id: string): Promise<void> {
    const existing = this.#tasks.get(id);
    if (existing === undefined) return;
    this.#tasks.delete(id);
    if (this.#tasks.size === 0) this.#stopTimer();
    await existing.task.destroy();
  }

  list(): ScheduleEntry[] {
    return [...this.#tasks.values()].map(({ entry }) => structuredClone(entry));
  }

  /**
   * The next tick of a schedule, or null if unknown. Always null with a clock: node-cron computes
   * the next run from wall time only.
   */
  nextRun(id: string): Date | null {
    if (this.#clock !== undefined) return null;
    return this.#tasks.get(id)?.task.getNextRun() ?? null;
  }

  /** Stops every schedule; call at process shutdown. */
  async close(): Promise<void> {
    this.#stopTimer();
    await Promise.all([...this.#tasks.keys()].map((id) => this.remove(id)));
  }

  #startTimer(clock: Clock): void {
    if (this.#timer !== undefined) return;
    this.#lastSecond = Math.floor(clock.now().getTime() / 1000);
    this.#timer = setInterval(() => this.#tick(clock), this.#tickMs);
  }

  #stopTimer(): void {
    if (this.#timer === undefined) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#lastSecond = undefined;
  }

  /** Fires each schedule once if any clock second since the last tick matches it. */
  #tick(clock: Clock): void {
    const last = this.#lastSecond;
    if (last === undefined) return;
    const now = Math.floor(clock.now().getTime() / 1000);
    // A clock that stands still or moves back fires nothing.
    if (now <= last) return;
    this.#lastSecond = now;
    const from = Math.max(last + 1, now - MAX_LOOKBACK_SECONDS + 1);
    for (const slot of this.#tasks.values()) {
      if (slot.busy) continue;
      for (let second = from; second <= now; second += 1) {
        if (slot.task.match(new Date(second * 1000))) {
          slot.busy = true;
          void this.#fire(slot.entry).finally(() => {
            slot.busy = false;
          });
          break;
        }
      }
    }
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
