// WP-311: the `housekeeping` Lambda entry and the local runner's two schedules.
import { createMemoryTrackingStore, MemoryJobQueue, TestClock } from '@spur/adapters-local';
import type { HousekeepingKind, HousekeepingResult } from '@spur/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHousekeeping,
  HOUSEKEEPING_SCHEDULES,
  housekeepingHandler,
  startHousekeepingSchedules,
} from '../src/housekeeping.ts';
import { buildHousekeeping } from '../src/worker.ts';
import { RUN, recordingLog, TENANT } from './support.ts';

const ID = '01900000-0000-7000-8000-0000000000c1';
const MINUTE = 60_000;

function memoryAdapters() {
  const clock = new TestClock('2026-12-24T10:00:00.000Z');
  return {
    clock,
    tracking: createMemoryTrackingStore({ clock }),
    queue: new MemoryJobQueue({ clock }),
  };
}

const done = (kind: HousekeepingKind): HousekeepingResult =>
  kind === 'daily'
    ? { kind, cutoffs: { payloads: '', metadata: '' }, counts: {}, failed: [] }
    : { kind, requeued: 0, skipped: 0, unroutable: 0, overdue: 0 };

afterEach(() => {
  vi.useRealTimers();
});

describe('housekeeping Lambda', () => {
  it('REQ-ENG-005 AC1 an every15m event requeues an expired lease over the worker adapters', async () => {
    const adapters = memoryAdapters();
    const { tracking, clock } = adapters;
    await tracking.createArtifact(TENANT, {
      id: ID,
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: RUN,
    });
    await tracking.takeLease(TENANT, ID, { stage: 'received' }, 300);
    clock.advanceSeconds(301);
    const { log, lines } = recordingLog();
    const metrics: string[] = [];
    const handler = housekeepingHandler(
      createHousekeeping(adapters, { log, metrics: (m) => void metrics.push(m) }),
      log,
    );
    expect(await handler({ kind: 'every15m' })).toMatchObject({ kind: 'every15m', requeued: 1 });
    expect((await tracking.getArtifact(TENANT, ID))?.status).toBe('queued');
    expect(lines).toContainEqual(expect.objectContaining({ message: 'housekeeping.done' }));
  });

  it('REQ-BLOB-003 AC5 a daily event logs retention counts', async () => {
    const { log, lines } = recordingLog();
    const handler = housekeepingHandler(
      createHousekeeping(memoryAdapters(), { log, metrics: () => {} }),
      log,
    );
    expect(await handler({ kind: 'daily' })).toMatchObject({ kind: 'daily', counts: {} });
    expect(lines).toContainEqual(expect.objectContaining({ message: 'housekeeping.retention' }));
  });

  it.each([{}, { kind: 'hourly' }, null, 'every15m'])(
    'AC5 an event that is not a housekeeping event fails with CONFIG_INVALID: %j',
    async (event) => {
      const { log, lines } = recordingLog();
      const run = vi.fn(async (kind: HousekeepingKind) => done(kind));
      await expect(housekeepingHandler(run, log)(event)).rejects.toMatchObject({
        code: 'CONFIG_INVALID',
      });
      expect(run).not.toHaveBeenCalled();
      expect(lines).toContainEqual(
        expect.objectContaining({ level: 'error', message: 'housekeeping.invalid_event' }),
      );
    },
  );

  it('AC3 a failed pass is logged and thrown, so the schedule sees it', async () => {
    const { log, lines } = recordingLog();
    const run = async () => {
      throw new Error('table down');
    };
    await expect(housekeepingHandler(run, log)({ kind: 'every15m' })).rejects.toThrow('table down');
    expect(lines).toContainEqual(
      expect.objectContaining({ message: 'housekeeping.failed', kind: 'every15m' }),
    );
  });

  it('REQ-ARC-002 SPUR_RUNTIME memory builds the housekeeping job', async () => {
    const { log } = recordingLog();
    const run = buildHousekeeping({ SPUR_RUNTIME: 'memory' }, { log });
    expect(await run('every15m')).toMatchObject({ kind: 'every15m', requeued: 0 });
    const probed = buildHousekeeping(
      { SPUR_RUNTIME: 'memory' },
      {
        log,
        metrics: () => {},
        retentionProbes: [{ name: 's3.payloads', window: 'payloads', count: async () => 4 }],
      },
    );
    expect(await probed('daily')).toMatchObject({ counts: { 's3.payloads': 4 } });
  });
});

describe('local schedules', () => {
  it('AC3 AC5 the 15-minute pass ticks on the quarter hour and the daily pass once a day', () => {
    const at = (iso: string) => Date.parse(iso);
    const [quarter, daily] = HOUSEKEEPING_SCHEDULES;
    expect(quarter?.kind).toBe('every15m');
    expect(quarter?.next(at('2026-12-24T10:00:00.000Z'))).toBe(15 * MINUTE);
    expect(quarter?.next(at('2026-12-24T10:14:00.000Z'))).toBe(MINUTE);
    expect(daily?.kind).toBe('daily');
    expect(daily?.next(at('2026-12-24T03:00:00.000Z'))).toBe(7 * MINUTE);
    expect(daily?.next(at('2026-12-24T03:07:00.000Z'))).toBe(24 * 60 * MINUTE);
  });

  it('AC3 AC5 both schedules run their pass, skip a tick while it still runs, and stop', async () => {
    vi.useFakeTimers();
    const clock = new TestClock('2026-12-24T03:00:00.000Z');
    const { log, lines } = recordingLog();
    const calls: HousekeepingKind[] = [];
    let release: () => void = () => {};
    const run = async (kind: HousekeepingKind) => {
      calls.push(kind);
      // The first daily pass is slow.
      if (kind === 'daily' && calls.filter((k) => k === 'daily').length === 1) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return done(kind);
    };
    const advance = async (ms: number) => {
      clock.advanceSeconds(ms / 1000);
      await vi.advanceTimersByTimeAsync(ms);
    };
    const timers = startHousekeepingSchedules(run, log, clock);
    await advance(7 * MINUTE);
    expect(calls).toEqual(['daily']);
    await advance(8 * MINUTE);
    expect(calls).toEqual(['daily', 'every15m']);
    await advance(24 * 60 * MINUTE);
    expect(calls.filter((k) => k === 'every15m')).toHaveLength(97);
    expect(calls.filter((k) => k === 'daily')).toHaveLength(1);
    expect(lines).toContainEqual(
      expect.objectContaining({ message: 'housekeeping.skipped', kind: 'daily' }),
    );
    const stopped = timers.stop();
    release();
    await stopped;
    const count = calls.length;
    await advance(60 * MINUTE);
    expect(calls).toHaveLength(count);
  });

  it('AC3 a failed scheduled pass is logged and the schedule goes on', async () => {
    vi.useFakeTimers();
    const clock = new TestClock('2026-12-24T10:00:00.000Z');
    const { log, lines } = recordingLog();
    let calls = 0;
    const timers = startHousekeepingSchedules(
      async (kind) => {
        if (kind !== 'every15m') return done(kind);
        calls += 1;
        throw new Error('boom');
      },
      log,
      clock,
    );
    for (let i = 0; i < 2; i++) {
      clock.advanceSeconds(15 * 60);
      await vi.advanceTimersByTimeAsync(15 * MINUTE);
    }
    expect(calls).toBe(2);
    expect(lines.filter((l) => l.message === 'housekeeping.failed')).toHaveLength(2);
    await timers.stop();
  });
});
