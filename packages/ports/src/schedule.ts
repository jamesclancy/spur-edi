import type { Job } from './queue.ts';

export interface ScheduleStore {
  /** Creates or replaces a schedule that sends `target` at each tick of `cron` in `timezone` (IANA). */
  upsert(id: string, cron: string, timezone: string, target: Job): Promise<void>;
  /** Removing an unknown id is a no-op. */
  remove(id: string): Promise<void>;
}
