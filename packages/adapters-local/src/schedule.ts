import { jobMessageSchema, SpurError } from '@spur/domain';
import type { Clock, Job, JobQueue, QueueName, ScheduleStore } from '@spur/ports';
import cron, { type ScheduledTask } from 'node-cron';
import { z } from 'zod';
import { CronNextMatcher } from './cron-next.ts';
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
   * reads the clock every `tickMs` and fires each schedule once when the clock has reached or
   * passed its next matching time. Only in-process callers (tests, the holdout runner) set it.
   */
  clock?: Clock;
  /** How often a clock-driven store reads the clock, in milliseconds. Default 1000. */
  tickMs?: number;
}

interface TaskSlot {
  entry: ScheduleEntry;
  task: ScheduledTask;
  /** Clock-driven only: computes the next matching clock time. */
  matcher?: CronNextMatcher;
  /** Clock-driven only: the next matching clock time, or null if none within the search range. */
  next?: Date | null;
  /** Clock-driven only: a send is in flight, so a due match is skipped (like `noOverlap`). */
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
  /** Clock-driven only: the clock time the last tick read. */
  #lastNow: Date | undefined;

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
    // Never started: used only to match clock times against the expression.
    const task = cron.createTask(entry.cron, () => undefined, {
      name: `spur-${id}`,
      timezone: entry.timezone,
    });
    const matcher = new CronNextMatcher(entry.cron, entry.timezone, task);
    const now = this.#clock.now();
    const next = matcher.nextAfter(now);
    this.#lastNow ??= now;
    this.#tasks.set(id, { entry, task, matcher, next, busy: false });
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

  /** The next tick of a schedule, or null if unknown; on the clock's time when one is set. */
  nextRun(id: string): Date | null {
    const slot = this.#tasks.get(id);
    if (slot === undefined) return null;
    if (this.#clock !== undefined) return slot.next ? new Date(slot.next) : null;
    return slot.task.getNextRun();
  }

  /** Stops every schedule; call at process shutdown. */
  async close(): Promise<void> {
    this.#stopTimer();
    await Promise.all([...this.#tasks.keys()].map((id) => this.remove(id)));
  }

  #startTimer(clock: Clock): void {
    if (this.#timer !== undefined) return;
    this.#timer = setInterval(() => this.#tick(clock), this.#tickMs);
  }

  #stopTimer(): void {
    if (this.#timer === undefined) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#lastNow = undefined;
  }

  /**
   * Fires each schedule whose next matching time the clock has reached or passed, then computes
   * its next match after the current clock time. One next-match search per due schedule, so a
   * tick's work does not grow with the size of a clock jump.
   */
  // SPEC-Q-425: a forward jump over any number of matching times fires the schedule once.
  // A clock that stands still or moves back fires nothing. After a move back, each schedule's
  // next match is searched again from the new time, so matches before the old next one still fire.
  #tick(clock: Clock): void {
    const now = clock.now();
    const movedBack = this.#lastNow !== undefined && now < this.#lastNow;
    this.#lastNow = now;
    for (const slot of this.#tasks.values()) {
      if (movedBack && slot.matcher !== undefined) {
        slot.next = slot.matcher.nextAfter(now);
        continue;
      }
      if (slot.matcher === undefined || !slot.next || now < slot.next) continue;
      slot.next = slot.matcher.nextAfter(now);
      // A match while the last send is in flight is skipped, like node-cron's `noOverlap`.
      if (slot.busy) continue;
      slot.busy = true;
      void this.#fire(slot.entry).finally(() => {
        slot.busy = false;
      });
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
