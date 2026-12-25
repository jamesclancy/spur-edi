// Clock control of one local scenario (CR-037 section 12, decision point 2, WP-314o): an offset
// clock given to the scenario's API and worker, a JobQueue wrapper that holds delayed sends on
// that clock, and a tracking wrapper that keeps the worker's housekeeping sweeps on its tenant.
// Each scenario stack builds its own, so a clock step reaches no other scenario (section 4).
import { SystemClock } from '@spur/adapters-local';
import type { Clock, Job, JobQueue, QueueName, TrackingStore } from '@spur/ports';

/** The longest `advanceSeconds` of one `clock` step: 30 days (WP-314o). */
export const MAX_ADVANCE_SECONDS = 30 * 86_400;

/** The system clock, read by default. */
const systemClock: Clock = new SystemClock();

/**
 * System time plus the scenario's advance. The advance only grows: time never moves back
 * (WP-314o out of scope), and real time keeps passing as it does on the system clock.
 */
export class OffsetClock implements Clock {
  #offsetMs: number;
  readonly #base: Clock;

  constructor(offsetMs = 0, base: Clock = systemClock) {
    this.#offsetMs = offsetMs;
    this.#base = base;
  }

  now(): Date {
    return new Date(this.#base.now().getTime() + this.#offsetMs);
  }

  /** How far the clock is ahead of the system clock, in milliseconds. */
  get offsetMs(): number {
    return this.#offsetMs;
  }

  /** Moves the clock forward by `seconds` (positive, at most 30 days). */
  advance(seconds: number): void {
    if (!(seconds > 0 && seconds <= MAX_ADVANCE_SECONDS)) {
      throw new RangeError('advanceSeconds must be positive and at most 30 days');
    }
    this.#offsetMs += Math.round(seconds * 1000);
  }

  /** Sets the offset a runner process sent; never lower than it is (the worker child). */
  setOffset(offsetMs: number): void {
    if (Number.isFinite(offsetMs) && offsetMs > this.#offsetMs) this.#offsetMs = offsetMs;
  }
}

/** Hands one delayed send to whoever holds it (the runner's `HeldSends`). */
export type Hold = (queue: QueueName, jobs: Job[], delaySeconds: number) => Promise<void>;

/**
 * A JobQueue whose sends without delay go straight to `inner`, and whose sends with a positive
 * `delaySeconds` go to `hold` instead, which sends them once the scenario clock reaches them.
 */
export function delayingQueue(inner: JobQueue, hold: Hold): JobQueue {
  return {
    send(queue, jobs, opts) {
      const delaySeconds = opts?.delaySeconds ?? 0;
      if (!(delaySeconds > 0)) return inner.send(queue, jobs);
      return hold(queue, jobs, delaySeconds);
    },
  };
}

/**
 * A held send arrives no sooner than this after it was held, however far a clock step moves.
 * The product sends a retry before it releases the artifact's lease (`requeueStage`), so a job
 * that arrived at once would find the lease held and be dropped as a duplicate. The product
 * guards that race with a minimum retry delay of 30 s (backoff.ts `MIN_STEP_SECONDS`); a clock
 * step removes the delay, so the runner keeps this much of it in real time: enough for the
 * lease release on a loaded machine, short enough that a scenario does not wait out the 30 s.
 */
export const MIN_HOLD_MS = 5_000;

/** After a release that failed, the next try. */
const RETRY_MS = 1_000;

interface Held {
  queue: QueueName;
  jobs: Job[];
  /** On the scenario clock. */
  dueMs: number;
  /** On the system clock: not before `MIN_HOLD_MS` after the hold. */
  notBeforeMs: number;
  seq: number;
}

export interface HeldSendsOptions {
  /** The system clock, for the real-time floor and the timer. Default the system clock. */
  realClock?: Clock;
  /** The real-time floor of each hold. Default `MIN_HOLD_MS`; tests set less. */
  minHoldMs?: number;
  /** A release that failed: the send stays held and is tried again. */
  warn?: (event: string, fields: Record<string, unknown>) => void;
}

/**
 * The delayed sends of one scenario, held in the runner's main process (WP-314o), so a worker
 * child killed by a fault step (WP-314n) loses none that the product had handed to its queue port.
 * Each is sent, without delay, once the scenario clock reaches its due time: by the timer as real
 * time passes, or at once by `release` after a clock step.
 */
export class HeldSends {
  readonly #clock: Clock;
  readonly #realNow: () => number;
  readonly #warn: NonNullable<HeldSendsOptions['warn']>;
  readonly #minHoldMs: number;
  #inner: JobQueue | undefined;
  #held: Held[] = [];
  #seq = 0;
  #timer: NodeJS.Timeout | undefined;
  #closed = false;
  /** Releases one at a time, in order. */
  #releasing: Promise<void> = Promise.resolve();

  constructor(clock: Clock, options: HeldSendsOptions = {}) {
    this.#clock = clock;
    const real = options.realClock ?? systemClock;
    this.#realNow = () => real.now().getTime();
    this.#warn = options.warn ?? (() => {});
    this.#minHoldMs = options.minHoldMs ?? MIN_HOLD_MS;
  }

  /** The queue held sends go to once due: the scenario's own, unwrapped. */
  wrap(inner: JobQueue): JobQueue {
    this.#inner = inner;
    return delayingQueue(inner, (queue, jobs, delaySeconds) =>
      this.hold(queue, jobs, delaySeconds),
    );
  }

  /** How many sends are held now. */
  get size(): number {
    return this.#held.length;
  }

  /** Holds a send until the scenario clock is `delaySeconds` on from now. */
  async hold(queue: QueueName, jobs: Job[], delaySeconds: number): Promise<void> {
    if (this.#closed) throw new Error('the scenario has ended');
    if (this.#inner === undefined) throw new Error('the scenario has no queue to send to');
    this.#held.push({
      queue,
      jobs: [...jobs],
      dueMs: this.#clock.now().getTime() + delaySeconds * 1000,
      notBeforeMs: this.#realNow() + this.#minHoldMs,
      seq: this.#seq++,
    });
    this.#arm();
  }

  /** Sends every held send that is due now; resolves once they are sent. */
  release(): Promise<void> {
    const run = this.#releasing.then(() => this.#sendDue());
    this.#releasing = run.catch(() => {});
    return run;
  }

  /** Drops what is held: the scenario's queues are deleted with it. */
  close(): void {
    this.#closed = true;
    this.#held = [];
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  async #sendDue(): Promise<void> {
    const inner = this.#inner;
    if (this.#closed || inner === undefined) return;
    const now = this.#clock.now().getTime();
    const real = this.#realNow();
    const due = this.#held
      .filter((h) => h.dueMs <= now && h.notBeforeMs <= real)
      .sort((a, b) => a.dueMs - b.dueMs || a.seq - b.seq);
    this.#held = this.#held.filter((h) => !due.includes(h));
    for (const [i, h] of due.entries()) {
      try {
        await inner.send(h.queue, h.jobs);
      } catch (error) {
        if (this.#closed) return;
        // This one and the rest stay held, in order, and are tried again.
        this.#held.push(...due.slice(i).map((d) => ({ ...d, notBeforeMs: real + RETRY_MS })));
        this.#warn('holdout.held_send_failed', {
          queue: h.queue,
          error: error instanceof Error ? error.name : 'unknown',
        });
        break;
      }
    }
    this.#arm();
  }

  /** One timer, for the next held send to come due in real time. */
  #arm(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#closed || this.#held.length === 0) return;
    const now = this.#clock.now().getTime();
    const real = this.#realNow();
    const wait = Math.min(
      ...this.#held.map((h) => Math.max(h.dueMs - now, h.notBeforeMs - real, 0)),
    );
    this.#timer = setTimeout(() => void this.release(), wait);
    this.#timer.unref();
  }
}

/** The tracking store methods that list items of every tenant: the housekeeping sweeps' reads. */
const ALL_TENANT_LISTS = [
  'listAckDue',
  'listExpiredLeases',
  'listStaleQueued',
  'listStaleMergeFiles',
] as const;

// SPEC-Q-605
/**
 * The tracking store of a scenario's worker, whose sweeps see only the scenario's tenant. The
 * housekeeping sweeps read every tenant's items (section 7 GSI2, GSI3, GSI5), so a pass on a
 * moved clock would mark another scenario's acknowledgements overdue and take its leases. Every
 * other method is the store's own.
 */
export function tenantSweeps(tracking: TrackingStore, tenantId: string): TrackingStore {
  type List = (...args: unknown[]) => Promise<{ items: { tenantId: string }[]; cursor?: string }>;
  const scoped = new Map<string, List>();
  for (const name of ALL_TENANT_LISTS) {
    const list = (tracking[name] as List).bind(tracking);
    scoped.set(name, async (...args) => {
      const page = await list(...args);
      return { ...page, items: page.items.filter((item) => item.tenantId === tenantId) };
    });
  }
  return new Proxy(tracking, {
    get(target, property, receiver) {
      const own = typeof property === 'string' ? scoped.get(property) : undefined;
      if (own !== undefined) return own;
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
