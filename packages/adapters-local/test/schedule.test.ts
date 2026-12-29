import type { DocumentJob } from '@spur/domain';
import type { Job, JobQueue, QueueName } from '@spur/ports';
import { makeJob } from '@spur/ports/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { CronScheduleStore, type Logger, TestClock } from '../src/index.ts';

class RecordingQueue implements JobQueue {
  readonly sent: { queue: QueueName; jobs: Job[] }[] = [];
  fail = false;
  async send(queue: QueueName, jobs: Job[]): Promise<void> {
    if (this.fail) throw new Error('queue down');
    this.sent.push({ queue, jobs });
  }
}

const stores: CronScheduleStore[] = [];
afterEach(async () => {
  await Promise.all(stores.splice(0).map((s) => s.close()));
});

describe('REQ-ARC-002 node-cron ScheduleStore', () => {
  it('REQ-ARC-002 sends the target job to the queue at each tick', async () => {
    const queue = new RecordingQueue();
    const store = new CronScheduleStore({ queue });
    stores.push(store);
    await store.upsert('every-second', '* * * * * *', 'UTC', makeJob(1));
    await expect.poll(() => queue.sent.length, { timeout: 3000, interval: 50 }).toBeGreaterThan(0);
    expect(queue.sent[0]).toEqual({ queue: 'ingest', jobs: [makeJob(1)] });
  });

  it('REQ-ARC-002 honours the time zone when computing the next tick', async () => {
    const store = new CronScheduleStore({ queue: new RecordingQueue() });
    stores.push(store);
    await store.upsert('tokyo', '0 0 9 * * *', 'Asia/Tokyo', makeJob(1));
    await store.upsert('utc', '0 0 9 * * *', 'UTC', makeJob(2));
    const tokyo = store.nextRun('tokyo');
    const utc = store.nextRun('utc');
    expect(tokyo?.getUTCHours()).toBe(0);
    expect(tokyo?.getUTCMinutes()).toBe(0);
    expect(utc?.getUTCHours()).toBe(9);
    expect(store.nextRun('unknown')).toBeNull();
  });

  it('REQ-ARC-002 stops ticking after remove, and logs a failed send without the job', async () => {
    const queue = new RecordingQueue();
    queue.fail = true;
    const lines: string[] = [];
    const logger: Logger = {
      info: (m) => lines.push(m),
      warn: (m) => lines.push(m),
      error: (m, d) => lines.push(`${m} ${JSON.stringify(d)}`),
    };
    const store = new CronScheduleStore({ queue, queueName: 'process', logger });
    stores.push(store);
    await store.upsert('failing', '* * * * * *', 'UTC', makeJob(1));
    await expect.poll(() => lines.length, { timeout: 3000, interval: 50 }).toBeGreaterThan(0);
    expect(lines[0]).toContain('schedule.send_failed');
    expect(lines[0]).not.toContain(makeJob(1).artifactId);
    await store.remove('failing');
    expect(store.list()).toEqual([]);
  });

  describe('WP-310c with an injected clock', () => {
    it('WP-310c REQ-CON-006 fires when the clock moves onto a matching second, never on wall time', async () => {
      const queue = new RecordingQueue();
      // Ten years from wall time, so a 09:00 schedule can only fire from the clock.
      const clock = new TestClock('2036-03-01T08:59:58.000Z');
      const store = new CronScheduleStore({ queue, clock, tickMs: 10 });
      stores.push(store);
      await store.upsert('nine', '0 0 9 * * *', 'UTC', makeJob(1));
      expect(store.nextRun('nine')?.toISOString()).toBe('2036-03-01T09:00:00.000Z');
      await new Promise((r) => setTimeout(r, 60));
      expect(queue.sent).toEqual([]);
      clock.set('2036-03-01T09:00:00.400Z');
      await expect.poll(() => queue.sent.length, { timeout: 2000, interval: 10 }).toBe(1);
      expect(queue.sent[0]).toEqual({ queue: 'ingest', jobs: [makeJob(1)] });
      // Later ticks on later, non-matching seconds do not fire it again.
      clock.set('2036-03-01T09:00:30.000Z');
      await new Promise((r) => setTimeout(r, 60));
      expect(queue.sent).toHaveLength(1);
    });

    it('WP-310c REQ-CON-006 a clock held still fires nothing, even on an every-second schedule', async () => {
      const queue = new RecordingQueue();
      const clock = new TestClock('2036-03-01T09:00:00.000Z');
      const store = new CronScheduleStore({ queue, clock, tickMs: 10 });
      stores.push(store);
      await store.upsert('every-second', '* * * * * *', 'UTC', makeJob(1));
      await new Promise((r) => setTimeout(r, 1200));
      expect(queue.sent).toEqual([]);
    });

    it('WP-310c honours the time zone and fires once per tick that crosses several matches', async () => {
      const queue = new RecordingQueue();
      const clock = new TestClock('2036-03-01T23:59:50.000Z');
      const store = new CronScheduleStore({ queue, clock, tickMs: 10 });
      stores.push(store);
      // 09:00 in Tokyo is 00:00 UTC.
      await store.upsert('tokyo', '0 0 9 * * *', 'Asia/Tokyo', makeJob(1));
      await store.upsert('every-second', '* * * * * *', 'UTC', makeJob(2));
      await new Promise((r) => setTimeout(r, 40));
      clock.set('2036-03-02T00:00:05.000Z');
      await expect
        .poll(() => queue.sent.length, { timeout: 2000, interval: 10 })
        .toBeGreaterThanOrEqual(2);
      await new Promise((r) => setTimeout(r, 40));
      const fired = queue.sent.map((s) => s.jobs[0] as DocumentJob | undefined);
      expect(fired.filter((j) => j?.artifactId === makeJob(1).artifactId)).toHaveLength(1);
      expect(fired.filter((j) => j?.artifactId === makeJob(2).artifactId)).toHaveLength(1);
    });

    it('SPEC-Q-425 a one-day forward jump over a daily time fires it once', async () => {
      const queue = new RecordingQueue();
      const clock = new TestClock('2036-03-01T08:00:00.000Z');
      const store = new CronScheduleStore({ queue, clock, tickMs: 10 });
      stores.push(store);
      await store.upsert('nine', '0 0 9 * * *', 'UTC', makeJob(1));
      await new Promise((r) => setTimeout(r, 40));
      clock.advance(24 * 60 * 60 * 1000);
      await expect.poll(() => queue.sent.length, { timeout: 2000, interval: 10 }).toBe(1);
      await new Promise((r) => setTimeout(r, 60));
      expect(queue.sent).toHaveLength(1);
      expect(store.nextRun('nine')?.toISOString()).toBe('2036-03-02T09:00:00.000Z');
    });

    it('SPEC-Q-425 a forward jump over several matches fires the schedule once', async () => {
      const queue = new RecordingQueue();
      const clock = new TestClock('2036-03-01T08:00:00.000Z');
      const store = new CronScheduleStore({ queue, clock, tickMs: 10 });
      stores.push(store);
      await store.upsert('quarter-hour', '0 */15 * * * *', 'UTC', makeJob(1));
      await store.upsert('nine', '0 0 9 * * *', 'Asia/Tokyo', makeJob(2));
      await new Promise((r) => setTimeout(r, 40));
      // Five days: 480 quarter hours and five Tokyo mornings.
      clock.advance(5 * 24 * 60 * 60 * 1000 + 60_000);
      await expect
        .poll(() => queue.sent.length, { timeout: 2000, interval: 10 })
        .toBeGreaterThanOrEqual(2);
      await new Promise((r) => setTimeout(r, 60));
      const fired = queue.sent.map((s) => (s.jobs[0] as DocumentJob | undefined)?.artifactId);
      expect(fired.filter((id) => id === makeJob(1).artifactId)).toHaveLength(1);
      expect(fired.filter((id) => id === makeJob(2).artifactId)).toHaveLength(1);
      expect(store.nextRun('quarter-hour')?.toISOString()).toBe('2036-03-06T08:15:00.000Z');
    });

    it('SPEC-Q-425 a forward jump that passes no matching time fires nothing', async () => {
      const queue = new RecordingQueue();
      const clock = new TestClock('2036-03-01T09:00:01.000Z');
      const store = new CronScheduleStore({ queue, clock, tickMs: 10 });
      stores.push(store);
      await store.upsert('nine', '0 0 9 * * *', 'UTC', makeJob(1));
      await new Promise((r) => setTimeout(r, 40));
      clock.set('2036-03-02T08:59:59.000Z');
      await new Promise((r) => setTimeout(r, 80));
      expect(queue.sent).toEqual([]);
      clock.set('2036-03-02T09:00:00.000Z');
      await expect.poll(() => queue.sent.length, { timeout: 2000, interval: 10 }).toBe(1);
    });

    it('SPEC-Q-425 finds next matches for day-of-month, last-day and nth-weekday rules', async () => {
      const clock = new TestClock('2036-03-01T00:00:00.000Z');
      const store = new CronScheduleStore({ queue: new RecordingQueue(), clock, tickMs: 10 });
      stores.push(store);
      await store.upsert('leap', '0 0 12 29 2 *', 'UTC', makeJob(1));
      await store.upsert('last', '0 30 6 L * *', 'Europe/Berlin', makeJob(2));
      await store.upsert('second-monday', '0 0 0 * * MON#2', 'America/New_York', makeJob(3));
      expect(store.nextRun('leap')?.toISOString()).toBe('2040-02-29T12:00:00.000Z');
      // 31 March 2036, 06:30 CEST.
      expect(store.nextRun('last')?.toISOString()).toBe('2036-03-31T04:30:00.000Z');
      // Monday 10 March 2036, midnight EDT.
      expect(store.nextRun('second-monday')?.toISOString()).toBe('2036-03-10T04:00:00.000Z');
    });

    it('SPEC-Q-425 a daily time in a DST gap is skipped that day and fires the next', async () => {
      const queue = new RecordingQueue();
      // 02:30 CET on 29 March 2036; Berlin skips 02:00 to 03:00 on 30 March.
      const clock = new TestClock('2036-03-29T01:30:00.000Z');
      const store = new CronScheduleStore({ queue, clock, tickMs: 10 });
      stores.push(store);
      await store.upsert('dst-gap', '0 30 2 * * *', 'Europe/Berlin', makeJob(4));
      expect(store.nextRun('dst-gap')?.toISOString()).toBe('2036-03-31T00:30:00.000Z');
      clock.set('2036-03-31T00:29:59.000Z');
      await new Promise((r) => setTimeout(r, 60));
      expect(queue.sent).toEqual([]);
      clock.set('2036-03-31T00:30:00.000Z');
      await expect.poll(() => queue.sent.length, { timeout: 2000, interval: 10 }).toBe(1);
    });

    it('SPEC-Q-425 after the clock moves back, it fires nothing then, and fires the next match', async () => {
      const queue = new RecordingQueue();
      const clock = new TestClock('2036-03-01T10:00:00.000Z');
      const store = new CronScheduleStore({ queue, clock, tickMs: 10 });
      stores.push(store);
      await store.upsert('nine', '0 0 9 * * *', 'UTC', makeJob(1));
      expect(store.nextRun('nine')?.toISOString()).toBe('2036-03-02T09:00:00.000Z');
      await new Promise((r) => setTimeout(r, 40));
      clock.set('2036-03-01T08:00:00.000Z');
      await expect
        .poll(() => store.nextRun('nine')?.toISOString(), { timeout: 2000, interval: 10 })
        .toBe('2036-03-01T09:00:00.000Z');
      expect(queue.sent).toEqual([]);
      clock.set('2036-03-01T09:00:00.000Z');
      await expect.poll(() => queue.sent.length, { timeout: 2000, interval: 10 }).toBe(1);
    });

    it('WP-310c skips a matching second while the last send is still in flight', async () => {
      let release: (() => void) | undefined;
      let calls = 0;
      const queue: JobQueue = {
        send: () => {
          calls += 1;
          return new Promise<void>((r) => {
            release = r;
          });
        },
      };
      const clock = new TestClock('2036-03-01T09:00:00.000Z');
      const store = new CronScheduleStore({ queue, clock, tickMs: 10 });
      stores.push(store);
      await store.upsert('every-second', '* * * * * *', 'UTC', makeJob(1));
      clock.advance(1000);
      await expect.poll(() => calls, { timeout: 2000, interval: 10 }).toBe(1);
      clock.advance(1000);
      await new Promise((r) => setTimeout(r, 60));
      expect(calls).toBe(1);
      release?.();
      clock.advance(1000);
      await expect.poll(() => calls, { timeout: 2000, interval: 10 }).toBe(2);
      release?.();
    });

    it('WP-310c stops reading the clock after the last schedule is removed', async () => {
      const queue = new RecordingQueue();
      const clock = new TestClock('2036-03-01T09:00:00.000Z');
      const store = new CronScheduleStore({ queue, clock, tickMs: 10 });
      stores.push(store);
      await store.upsert('every-second', '* * * * * *', 'UTC', makeJob(1));
      await store.remove('every-second');
      clock.advance(5000);
      await new Promise((r) => setTimeout(r, 60));
      expect(queue.sent).toEqual([]);
    });
  });
});
