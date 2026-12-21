import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Job, ScheduleStore } from '../src/index.ts';
import { type AdapterCleanup, type AdapterFactory, expectSpurError } from './helpers.ts';
import { makeJob } from './queue.ts';

export interface ScheduleEntry {
  id: string;
  cron: string;
  timezone: string;
  target: Job;
}

export interface ScheduleStoreHarness {
  store: ScheduleStore;
  /** The schedules the adapter currently holds. */
  list(): Promise<ScheduleEntry[]>;
}

/** REQ-ARC-003 shared ScheduleStore suite (section 4 Scheduler row). */
export function describeScheduleStore(
  name: string,
  makeAdapter: AdapterFactory<ScheduleStoreHarness>,
  cleanup: AdapterCleanup<ScheduleStoreHarness> = async () => {},
): void {
  describe(`REQ-ARC-003 ScheduleStore contract: ${name}`, () => {
    let h: ScheduleStoreHarness;
    beforeEach(async () => {
      h = await makeAdapter();
    });
    afterEach(async () => {
      await cleanup(h);
    });

    it('REQ-ARC-003 upsert creates and then replaces a schedule', async () => {
      await h.store.upsert('route-1', '*/15 * * * *', 'Europe/Amsterdam', makeJob(1));
      expect(await h.list()).toEqual([
        { id: 'route-1', cron: '*/15 * * * *', timezone: 'Europe/Amsterdam', target: makeJob(1) },
      ]);
      await h.store.upsert('route-1', '0 6 * * 1-5', 'America/New_York', makeJob(2));
      expect(await h.list()).toEqual([
        { id: 'route-1', cron: '0 6 * * 1-5', timezone: 'America/New_York', target: makeJob(2) },
      ]);
    });

    it('REQ-ARC-003 remove deletes a schedule and ignores an unknown id', async () => {
      await h.store.upsert('route-1', '*/5 * * * *', 'UTC', makeJob(1));
      await h.store.upsert('route-2', '*/5 * * * *', 'UTC', makeJob(2));
      await h.store.remove('route-1');
      await h.store.remove('route-unknown');
      expect((await h.list()).map((e) => e.id)).toEqual(['route-2']);
    });

    it('REQ-CON-003 rejects an invalid cron expression, time zone or target job', async () => {
      await expectSpurError(
        h.store.upsert('r', 'every minute', 'UTC', makeJob(1)),
        'CONFIG_INVALID',
      );
      await expectSpurError(
        h.store.upsert('r', '* * * * *', 'Mars/Olympus', makeJob(1)),
        'CONFIG_INVALID',
      );
      const bad = { ...makeJob(1), attempt: -1 } as Job;
      await expectSpurError(h.store.upsert('r', '* * * * *', 'UTC', bad), 'CONFIG_INVALID');
      await expectSpurError(h.store.upsert('', '* * * * *', 'UTC', makeJob(1)), 'CONFIG_INVALID');
      expect(await h.list()).toEqual([]);
    });
  });
}
