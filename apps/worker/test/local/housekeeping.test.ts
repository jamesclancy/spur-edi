// WP-311: the local runner starts the two housekeeping schedules with the worker.
import { describe, expect, it, vi } from 'vitest';
import * as housekeeping from '../../src/housekeeping.ts';
import { demoSetup, memoryRuntime, startDemoWorker } from './support.ts';

vi.mock('../../src/housekeeping.ts', async (original) => {
  const actual = await original<typeof import('../../src/housekeeping.ts')>();
  return { ...actual, startHousekeepingSchedules: vi.fn(actual.startHousekeepingSchedules) };
});

describe('local housekeeping schedules (WP-311)', () => {
  it('AC3 AC5 the local worker starts the housekeeping schedules on its clock and stops them', async () => {
    const start = vi.mocked(housekeeping.startHousekeepingSchedules);
    start.mockClear();
    const setup = await demoSetup();
    const runtime = await memoryRuntime(setup);
    const worker = await startDemoWorker(setup, { runtime });
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]?.[2]).toBe(runtime.adapters.clock);
    const timers = start.mock.results[0]?.value as housekeeping.HousekeepingTimers;
    const stop = vi.spyOn(timers, 'stop');
    await worker.stop();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('AC3 housekeeping false starts no schedule', async () => {
    const start = vi.mocked(housekeeping.startHousekeepingSchedules);
    start.mockClear();
    const setup = await demoSetup();
    await startDemoWorker(setup, { housekeeping: false });
    expect(start).not.toHaveBeenCalled();
  });
});
