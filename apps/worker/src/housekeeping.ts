import { SpurError } from '@spur/domain';
import {
  createMetrics,
  type EngineAdapters,
  errorFields,
  type HousekeepingKind,
  type HousekeepingResult,
  housekeepingKindSchema,
  type LogSink,
  type MetricsSink,
  parseStaleQueuedSeconds,
  type RetentionProbe,
  runHousekeeping,
  type ScheduleRetry,
} from '@spur/engine';
import type { Clock } from '@spur/ports';
import { z } from 'zod';

/** Runs one housekeeping pass over an adapter set. */
export type Housekeeping = (kind: HousekeepingKind) => Promise<HousekeepingResult>;

export interface HousekeepingOptions {
  log: LogSink;
  metrics: MetricsSink;
  retentionProbes?: readonly RetentionProbe[];
  /**
   * Overrides the queued safety net's age limit, `STALE_QUEUED_SECONDS` (CR-035 Decision 1): a
   * positive integer of seconds, else `CONFIG_INVALID`. Only the local runner and tests set it; the
   * `aws` Lambda entry (`buildHousekeeping`) cannot.
   */
  staleQueuedSeconds?: number;
  /** Finishes poll schedule syncs that failed (WP-857); the `aws` Lambda entry sets it. */
  scheduleRetry?: ScheduleRetry;
}

/** The housekeeping job over the worker's adapters (section 4 Lambda `housekeeping`). */
export function createHousekeeping(
  adapters: Pick<EngineAdapters, 'tracking' | 'queue' | 'clock'>,
  options: HousekeepingOptions,
): Housekeeping {
  const { tracking, queue, clock } = adapters;
  const { log, metrics, retentionProbes, scheduleRetry } = options;
  const staleQueuedSeconds =
    options.staleQueuedSeconds === undefined
      ? undefined
      : parseStaleQueuedSeconds(options.staleQueuedSeconds);
  return (kind) =>
    runHousekeeping(
      {
        tracking,
        queue,
        clock,
        log,
        metrics: createMetrics(metrics, clock),
        ...(retentionProbes === undefined ? {} : { retentionProbes }),
        ...(staleQueuedSeconds === undefined ? {} : { staleQueuedSeconds }),
        ...(scheduleRetry === undefined ? {} : { scheduleRetry }),
      },
      kind,
    );
}

/** What each schedule sends to the Lambda: `{ "kind": "every15m" }` or `{ "kind": "daily" }`. */
const eventSchema = z.object({ kind: housekeepingKindSchema });

/**
 * A Lambda handler for the two housekeeping schedules. An event that is not one of them throws
 * `CONFIG_INVALID`; a failed pass throws, so the schedule's retry policy and alarms see it.
 */
export function housekeepingHandler(
  run: Housekeeping,
  log: LogSink,
): (event: unknown) => Promise<HousekeepingResult> {
  return async (event) => {
    const parsed = eventSchema.safeParse(event);
    if (!parsed.success) {
      log.error('housekeeping.invalid_event', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code })),
      });
      throw new SpurError('CONFIG_INVALID', 'Not a housekeeping event', {
        details: { expected: housekeepingKindSchema.options },
      });
    }
    try {
      return await run(parsed.data.kind);
    } catch (error) {
      log.error('housekeeping.failed', { kind: parsed.data.kind, ...errorFields(error) });
      throw error;
    }
  };
}

const QUARTER_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** The daily pass runs at 03:07 UTC, off the 15-minute ticks. */
const DAILY_OFFSET_MS = 3 * 60 * 60_000 + 7 * 60_000;

export interface HousekeepingSchedule {
  kind: HousekeepingKind;
  /** Milliseconds from `now` to the next tick. */
  next(now: number): number;
}

/** The two schedules of section 16 "Operations": every 15 minutes, and daily. */
export const HOUSEKEEPING_SCHEDULES: readonly HousekeepingSchedule[] = [
  { kind: 'every15m', next: (now) => QUARTER_MS - (now % QUARTER_MS) },
  {
    kind: 'daily',
    next: (now) => DAY_MS - ((((now - DAILY_OFFSET_MS) % DAY_MS) + DAY_MS) % DAY_MS),
  },
];

export interface HousekeepingTimers {
  /** Stops both schedules and waits for a pass in flight. */
  stop(): Promise<void>;
}

/**
 * The housekeeping passes of one local process with their guards: at most one pass of each kind
 * runs at a time, whether the schedule or a caller started it (WP-310c, CR-037 decision point 2).
 */
export interface HousekeepingPasses {
  /**
   * Runs the 15-minute pass now. A pass of the kind in flight is waited for first, then a fresh
   * pass runs, so it sees the clock as it is when it starts. Rejects with the pass's error.
   */
  every15m(): Promise<HousekeepingResult>;
  /** Runs the daily pass now, as `every15m` does. */
  daily(): Promise<HousekeepingResult>;
  /** A scheduled tick: skipped, with a warning, while a pass of the kind runs. Never rejects. */
  tick(kind: HousekeepingKind): void;
  /** Waits for every pass in flight. */
  idle(): Promise<void>;
}

/** Wraps a housekeeping job in the guards shared by its schedules and run-now callers. */
export function createHousekeepingPasses(run: Housekeeping, log: LogSink): HousekeepingPasses {
  // Settles when the pass settles, never rejects.
  const running = new Map<HousekeepingKind, Promise<void>>();
  const start = (kind: HousekeepingKind): Promise<HousekeepingResult> => {
    // A job that throws before its first await still settles the guard.
    const pass = Promise.resolve().then(() => run(kind));
    const settled = pass.then(
      () => undefined,
      () => undefined,
    );
    running.set(kind, settled);
    void settled.then(() => {
      if (running.get(kind) === settled) running.delete(kind);
    });
    return pass;
  };
  const now = async (kind: HousekeepingKind): Promise<HousekeepingResult> => {
    // Another caller may start a pass while this one waits, so check again after each wait.
    for (let inFlight = running.get(kind); inFlight; inFlight = running.get(kind)) {
      await inFlight;
    }
    return start(kind);
  };
  return {
    every15m: () => now('every15m'),
    daily: () => now('daily'),
    tick(kind) {
      if (running.has(kind)) {
        log.warn('housekeeping.skipped', { kind, reason: 'still running' });
        return;
      }
      start(kind).catch((error: unknown) =>
        log.error('housekeeping.failed', { kind, ...errorFields(error) }),
      );
    },
    async idle() {
      while (running.size > 0) await Promise.all(running.values());
    },
  };
}

/**
 * The local runner's housekeeping schedules: each pass runs at its next tick, and a tick that comes
 * while the same pass still runs, scheduled or run now through the same `HousekeepingPasses`, is
 * skipped. Errors are logged; the schedule goes on.
 */
export function startHousekeepingSchedules(
  run: Housekeeping | HousekeepingPasses,
  log: LogSink,
  clock: Clock,
): HousekeepingTimers {
  const passes = typeof run === 'function' ? createHousekeepingPasses(run, log) : run;
  const now = (): number => clock.now().getTime();
  const timers = new Map<HousekeepingKind, NodeJS.Timeout>();
  let stopped = false;
  const arm = (schedule: HousekeepingSchedule): void => {
    if (stopped) return;
    const timer = setTimeout(() => {
      arm(schedule);
      passes.tick(schedule.kind);
    }, schedule.next(now()));
    timer.unref();
    timers.set(schedule.kind, timer);
  };
  for (const schedule of HOUSEKEEPING_SCHEDULES) arm(schedule);
  return {
    async stop() {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      await passes.idle();
    },
  };
}
