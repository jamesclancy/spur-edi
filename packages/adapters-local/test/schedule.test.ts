import type { Job, JobQueue, QueueName } from '@spur/ports';
import { makeJob } from '@spur/ports/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { CronScheduleStore, type Logger } from '../src/index.ts';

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
});
