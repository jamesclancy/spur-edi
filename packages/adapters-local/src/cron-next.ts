import cron, { type ScheduledTask } from 'node-cron';

/**
 * The most local days one search walks. Eight years covers the longest gap between two
 * 29 February matches (across a skipped leap year such as 2100).
 */
const MAX_DAYS = 366 * 8;

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const laterInDay = (hour: number, minute: number, second: number, bound: LocalParts): boolean =>
  hour * 3600 + minute * 60 + second > bound.hour * 3600 + bound.minute * 60 + bound.second;

const asc = (values: readonly (number | string)[]): number[] =>
  values.filter((v): v is number => typeof v === 'number').sort((a, b) => a - b);

/**
 * Finds the next time a cron expression matches after a given instant, on any clock.
 * node-cron's own `getNextRun` reads wall time only, so this walks local days in the schedule's
 * time zone and tries only the second, minute and hour values the expression allows; node-cron's
 * `match` stays the judge of every candidate (day of month, `L`, `#`, weekday, month).
 *
 * It follows node-cron 4's own next-run walk, which drives the wall-time path, so a schedule
 * fires at the same instants with and without an injected clock.
 */
// SPEC-Q-448: at a DST fall-back each repeated local time is one candidate, as in node-cron's
// walk, so it fires once, not once per occurrence. node-cron takes the instant `guess - offset at
// guess` reads back to (the first occurrence in New York, the second in Berlin), and a repeated
// hour of an every-15-minutes poll is skipped in one of its two occurrences.

export class CronNextMatcher {
  readonly #task: ScheduledTask;
  readonly #format: Intl.DateTimeFormat;
  readonly #seconds: number[];
  readonly #minutes: number[];
  readonly #hours: number[];
  readonly #months: ReadonlySet<number>;

  constructor(expression: string, timezone: string, task: ScheduledTask) {
    this.#task = task;
    this.#format = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    const fields = cron.parse(expression);
    this.#seconds = asc(fields.second);
    this.#minutes = asc(fields.minute);
    this.#hours = asc(fields.hour);
    this.#months = new Set(asc(fields.month));
  }

  /** The first matching instant strictly after `after`'s whole second, or null within MAX_DAYS. */
  nextAfter(after: Date): Date | null {
    const baseMs = Math.floor(after.getTime() / 1000) * 1000;
    const base = this.#parts(baseMs);
    let { year, month, day } = base;
    for (let i = 0; i < MAX_DAYS; i += 1) {
      if (this.#months.has(month)) {
        const found = this.#firstOnDay(year, month, day, i === 0 ? base : undefined, baseMs);
        if (found !== null) return new Date(found);
      }
      const next = new Date(Date.UTC(year, month - 1, day + 1));
      year = next.getUTCFullYear();
      month = next.getUTCMonth() + 1;
      day = next.getUTCDate();
    }
    return null;
  }

  #firstOnDay(
    year: number,
    month: number,
    day: number,
    lower: LocalParts | undefined,
    baseMs: number,
  ): number | null {
    for (const hour of this.#hours) {
      if (lower !== undefined && hour < lower.hour) continue;
      for (const minute of this.#minutes) {
        if (lower !== undefined && hour === lower.hour && minute < lower.minute) continue;
        for (const second of this.#seconds) {
          // Like node-cron, only wall times later in the day than the start count on its first
          // day, so a time repeated at a DST fall-back is not tried again from its second hour.
          if (lower !== undefined && !laterInDay(hour, minute, second, lower)) continue;
          const local = { year, month, day, hour, minute, second };
          const ts = this.#toInstant(local);
          if (ts <= baseMs) continue;
          if (this.#task.match(new Date(ts))) return ts;
          // The time exists on this day and its second, minute and hour are allowed, so the day
          // itself (day of month, weekday) does not match: skip the rest of it.
          if (this.#sameParts(this.#parts(ts), local)) return null;
        }
      }
    }
    return null;
  }

  #parts(ms: number): LocalParts {
    const out: Record<string, number> = {};
    for (const p of this.#format.formatToParts(new Date(ms))) {
      if (p.type !== 'literal') out[p.type] = Number(p.value);
    }
    return {
      year: out.year ?? 0,
      month: out.month ?? 0,
      day: out.day ?? 0,
      hour: out.hour ?? 0,
      minute: out.minute ?? 0,
      second: out.second ?? 0,
    };
  }

  #offset(ms: number): number {
    const p = this.#parts(ms);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms;
  }

  /**
   * The instant a local wall time names in the schedule's zone, chosen as node-cron 4 does: in a
   * DST fold, the first of `guess - offset` candidates that reads back to the wall time; in a DST
   * gap, where neither does, the later candidate.
   */
  #toInstant(p: LocalParts): number {
    const guess = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const first = this.#offset(guess);
    const candidate1 = guess - first;
    const second = this.#offset(candidate1);
    if (second === first) return candidate1;
    const candidate2 = guess - second;
    if (this.#sameParts(this.#parts(candidate1), p)) return candidate1;
    if (this.#sameParts(this.#parts(candidate2), p)) return candidate2;
    return Math.max(candidate1, candidate2);
  }

  #sameParts(a: LocalParts, b: LocalParts): boolean {
    return (
      a.year === b.year &&
      a.month === b.month &&
      a.day === b.day &&
      a.hour === b.hour &&
      a.minute === b.minute &&
      a.second === b.second
    );
  }
}
