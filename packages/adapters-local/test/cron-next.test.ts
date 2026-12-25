import cron from 'node-cron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CronNextMatcher } from '../src/cron-next.ts';

const tasks: { destroy(): unknown }[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(tasks.splice(0).map((t) => t.destroy()));
});

function setup(expression: string, timezone: string) {
  const task = cron.createTask(expression, () => undefined, { timezone });
  tasks.push(task);
  return { task, matcher: new CronNextMatcher(expression, timezone, task) };
}

/** Chains `nextAfter` from `from` and returns every match up to `until`. */
function chain(matcher: CronNextMatcher, from: string, until: string): string[] {
  const end = new Date(until).getTime();
  const out: string[] = [];
  let at: Date | null = new Date(from);
  for (;;) {
    at = matcher.nextAfter(at);
    if (at === null || at.getTime() > end) return out;
    out.push(at.toISOString());
  }
}

/** node-cron's own wall-time path: its next runs, read with wall time set to `from`. */
function wallRuns(task: ReturnType<typeof cron.createTask>, from: string, count: number): string[] {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(from) });
  try {
    return task.getNextRuns(count).map((d) => d.toISOString());
  } finally {
    vi.useRealTimers();
  }
}

describe('WP-310c next match at DST changes, as node-cron fires on wall time', () => {
  it('SPEC-Q-448 */15 in America/New_York across the 2026-11-01 fall-back matches node-cron', () => {
    const { task, matcher } = setup('*/15 * * * *', 'America/New_York');
    const found = chain(matcher, '2026-11-01T04:00:00.000Z', '2026-11-01T10:00:00.000Z');
    expect(found).toEqual(wallRuns(task, '2026-11-01T04:00:00.000Z', found.length));
    // Each repeated local time fires once, in its first (EDT) hour: 01:45 EDT, then 02:00 EST.
    expect(found).toContain('2026-11-01T05:45:00.000Z');
    expect(found[found.indexOf('2026-11-01T05:45:00.000Z') + 1]).toBe('2026-11-01T07:00:00.000Z');
  });

  it('SPEC-Q-448 */15 in Europe/Berlin across the 2026-10-25 fall-back matches node-cron', () => {
    const { task, matcher } = setup('*/15 * * * *', 'Europe/Berlin');
    const found = chain(matcher, '2026-10-24T22:00:00.000Z', '2026-10-25T03:00:00.000Z');
    expect(found).toEqual(wallRuns(task, '2026-10-24T22:00:00.000Z', found.length));
    // Each repeated local time fires once, in its second (CET) hour: 01:45 CEST, then 02:00 CET.
    expect(found[found.indexOf('2026-10-24T23:45:00.000Z') + 1]).toBe('2026-10-25T01:00:00.000Z');
  });

  it('SPEC-Q-448 a daily 01:30 in America/New_York fires once on the fall-back day', () => {
    const { task, matcher } = setup('30 1 * * *', 'America/New_York');
    const found = chain(matcher, '2026-10-31T12:00:00.000Z', '2026-11-03T12:00:00.000Z');
    expect(found).toEqual([
      '2026-11-01T05:30:00.000Z',
      '2026-11-02T06:30:00.000Z',
      '2026-11-03T06:30:00.000Z',
    ]);
    expect(found).toEqual(wallRuns(task, '2026-10-31T12:00:00.000Z', 3));
  });

  it('SPEC-Q-448 a daily 01:30 in Australia/Lord_Howe fires once in its 30-minute fold', () => {
    const { task, matcher } = setup('0 30 1 * * *', 'Australia/Lord_Howe');
    const found = chain(matcher, '2027-04-02T00:00:00.000Z', '2027-04-05T00:00:00.000Z');
    // 3 April 01:30 LHDT, then 4 April 01:30 in its second occurrence (LHST, +10:30).
    expect(found).toEqual([
      '2027-04-02T14:30:00.000Z',
      '2027-04-03T15:00:00.000Z',
      '2027-04-04T15:00:00.000Z',
    ]);
    expect(found).toEqual(wallRuns(task, '2027-04-02T00:00:00.000Z', 3));
  });

  it('SPEC-Q-448 a clock that starts inside a repeated hour gets the same next match as node-cron', () => {
    const starts = [
      ['*/15 * * * *', 'America/New_York', '2026-11-01T05:50:07.000Z'],
      ['*/15 * * * *', 'America/New_York', '2026-11-01T06:20:00.000Z'],
      ['*/15 * * * *', 'Europe/Berlin', '2026-10-25T00:20:00.000Z'],
      // 02:00:28 CEST: node-cron's next is 02:15 CET, not 02:00 CET again.
      ['*/15 * * * *', 'Europe/Berlin', '2026-10-25T00:00:28.000Z'],
      ['0 */7 2-3 * * *', 'Europe/Berlin', '2026-10-25T00:00:28.000Z'],
      ['*/20 * * * * *', 'Australia/Lord_Howe', '2027-04-03T14:38:56.000Z'],
      ['*/15 * * * *', 'Europe/Berlin', '2026-10-25T01:20:00.000Z'],
      ['0 30 1 * * *', 'Australia/Lord_Howe', '2027-04-03T14:40:00.000Z'],
    ] as const;
    for (const [expression, timezone, from] of starts) {
      const { task, matcher } = setup(expression, timezone);
      expect(matcher.nextAfter(new Date(from))?.toISOString(), `${timezone} ${from}`).toBe(
        wallRuns(task, from, 1)[0],
      );
    }
  });

  it('SPEC-Q-425 a daily 02:30 in Europe/Berlin skips the 2036-03-30 spring-forward gap', () => {
    const { task, matcher } = setup('0 30 2 * * *', 'Europe/Berlin');
    // After 02:30 CET on 29 March, 02:30 does not exist on 30 March; the next is 02:30 CEST on 31 March.
    expect(matcher.nextAfter(new Date('2036-03-29T01:30:00.000Z'))?.toISOString()).toBe(
      '2036-03-31T00:30:00.000Z',
    );
    expect(wallRuns(task, '2036-03-29T01:30:00.000Z', 1)).toEqual(['2036-03-31T00:30:00.000Z']);
  });
});
