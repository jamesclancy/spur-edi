// WP-311: the `housekeeping` Lambda entry and the local runner's two schedules.

import { readFile } from 'node:fs/promises';
import {
  createAdapters,
  createMemoryTrackingStore,
  MemoryJobQueue,
  TestClock,
} from '@spur/adapters-local';
import {
  type HousekeepingKind,
  type HousekeepingResult,
  markSchedulesPending,
  pendingSchedules,
} from '@spur/engine';
import type { CompiledConfig } from '@spur/ports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHousekeeping,
  createHousekeepingPasses,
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
    : {
        kind,
        requeued: 0,
        skipped: 0,
        unroutable: 0,
        queuedResent: 0,
        queuedSkipped: 0,
        queuedUnroutable: 0,
        flushResent: 0,
        flushSkipped: 0,
        flushNotDue: 0,
        flushUnknown: 0,
        overdue: 0,
        schedulesSynced: 0,
        schedulesFailed: 0,
      };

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

  it.each([
    ['aws', []],
    ['memory', [TENANT]],
  ])('REQ-ARC-002 WP-857 AC4 under %s the pass leaves %j pending', async (runtime, left) => {
    const adapters = createAdapters('memory', {});
    await markSchedulesPending(adapters.tracking, TENANT, new Date(0));
    vi.spyOn(adapters.configSnapshots, 'current').mockResolvedValue({
      tenantId: TENANT,
      version: 1,
      channels: [],
    } as unknown as CompiledConfig);
    const { log } = recordingLog();
    await buildHousekeeping(
      { SPUR_RUNTIME: runtime },
      { log, metrics: () => {} },
      adapters,
    )('every15m');
    expect(Object.keys(await pendingSchedules(adapters.tracking))).toEqual(left);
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

  it('CR-035 AC13 the queued age limit is 1800 s unless the local runner or a test lowers it', async () => {
    const queuedFor = async (seconds: number, staleQueuedSeconds?: number) => {
      const adapters = memoryAdapters();
      await adapters.tracking.createArtifact(TENANT, {
        id: ID,
        kind: 'file',
        direction: 'in',
        stage: 'received',
        runId: RUN,
      });
      adapters.clock.advanceSeconds(seconds);
      const { log } = recordingLog();
      const run = createHousekeeping(adapters, {
        log,
        metrics: () => {},
        ...(staleQueuedSeconds === undefined ? {} : { staleQueuedSeconds }),
      });
      return run('every15m');
    };
    expect(await queuedFor(1800)).toMatchObject({ queuedResent: 0 });
    expect(await queuedFor(1801)).toMatchObject({ queuedResent: 1 });
    expect(await queuedFor(61, 60)).toMatchObject({ queuedResent: 1 });
  });

  it.each([0, -1, 1.5, Number.NaN])(
    'CR-035 AC13 an age-limit override that is not a positive integer is CONFIG_INVALID: %s',
    (staleQueuedSeconds) => {
      const { log } = recordingLog();
      expect(() =>
        createHousekeeping(memoryAdapters(), { log, metrics: () => {}, staleQueuedSeconds }),
      ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    },
  );

  it('CR-035 AC13 the Lambda entry takes no age-limit override and ignores the local variable', async () => {
    const { log } = recordingLog();
    const options = { log, metrics: () => {}, staleQueuedSeconds: 60 };
    // @ts-expect-error the Lambda entry has no override (CR-035 Decision 1).
    const typed: Parameters<typeof buildHousekeeping>[1] = { staleQueuedSeconds: 60 };
    void typed;
    const run = buildHousekeeping(
      { SPUR_RUNTIME: 'memory', SPUR_STALE_QUEUED_SECONDS: '60' },
      options as Parameters<typeof buildHousekeeping>[1],
    );
    expect(await run('every15m')).toMatchObject({ kind: 'every15m', queuedResent: 0 });
    const source = await readFile(
      new URL('../src/lambda/housekeeping.ts', import.meta.url),
      'utf8',
    );
    expect(source).toContain('buildHousekeeping(process.env)');
    expect(source).not.toMatch(/staleQueued|STALE_QUEUED/i);
  });

  it('REQ-ARC-002 SPUR_RUNTIME memory builds the housekeeping job', async () => {
    const { log } = recordingLog();
    const run = buildHousekeeping({ SPUR_RUNTIME: 'memory' }, { log, metrics: () => {} });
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

/** A housekeeping job whose passes end only when released; counts passes running at once. */
function gatedJob() {
  const calls: HousekeepingKind[] = [];
  const releases: (() => void)[] = [];
  const active = new Map<HousekeepingKind, number>();
  let maxActive = 0;
  const run = async (kind: HousekeepingKind) => {
    calls.push(kind);
    const now = (active.get(kind) ?? 0) + 1;
    active.set(kind, now);
    maxActive = Math.max(maxActive, now);
    await new Promise<void>((resolve) => releases.push(resolve));
    active.set(kind, (active.get(kind) ?? 1) - 1);
    return done(kind);
  };
  return {
    run,
    calls,
    maxActive: () => maxActive,
    release: () => releases.shift()?.(),
    pending: () => releases.length,
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('run-now housekeeping (WP-310c)', () => {
  it('WP-310c AC3 a run-now pass while the scheduled pass runs waits for it, then runs alone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const clock = new TestClock('2026-12-24T10:00:00.000Z');
    const { log } = recordingLog();
    const job = gatedJob();
    const passes = createHousekeepingPasses(job.run, log);
    const timers = startHousekeepingSchedules(passes, log, clock);
    clock.advanceSeconds(15 * 60);
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(job.calls).toEqual(['every15m']);

    let result: HousekeepingResult | undefined;
    const now = passes.every15m().then((r) => {
      result = r;
    });
    await flush();
    // Still the scheduled pass alone.
    expect(job.calls).toEqual(['every15m']);
    job.release();
    await flush();
    expect(job.calls).toEqual(['every15m', 'every15m']);
    expect(result).toBeUndefined();
    job.release();
    await now;
    expect(result).toMatchObject({ kind: 'every15m' });
    expect(job.maxActive()).toBe(1);
    await timers.stop();
  });

  it('WP-310c AC3 a scheduled tick while a run-now pass runs is skipped', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const clock = new TestClock('2026-12-24T10:00:00.000Z');
    const { log, lines } = recordingLog();
    const job = gatedJob();
    const passes = createHousekeepingPasses(job.run, log);
    const timers = startHousekeepingSchedules(passes, log, clock);
    const now = passes.every15m();
    await flush();
    clock.advanceSeconds(15 * 60);
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(job.calls).toEqual(['every15m']);
    expect(lines).toContainEqual(
      expect.objectContaining({ message: 'housekeeping.skipped', kind: 'every15m' }),
    );
    job.release();
    await now;
    const stopped = timers.stop();
    await stopped;
    expect(job.maxActive()).toBe(1);
  });

  it('WP-310c AC3 two run-now passes of one kind run one after the other; kinds do not wait on each other', async () => {
    const { log } = recordingLog();
    const job = gatedJob();
    const passes = createHousekeepingPasses(job.run, log);
    const first = passes.every15m();
    const second = passes.every15m();
    const daily = passes.daily();
    await flush();
    expect(job.calls).toEqual(['every15m', 'daily']);
    // Each release ends the oldest pass in flight.
    job.release();
    await first;
    await flush();
    expect(job.calls).toEqual(['every15m', 'daily', 'every15m']);
    job.release();
    await daily;
    job.release();
    await second;
    expect(job.maxActive()).toBe(1);
    await passes.idle();
  });

  it('WP-310c AC3 a failed run-now pass rejects with its error and frees the guard', async () => {
    const { log } = recordingLog();
    let fail = true;
    const passes = createHousekeepingPasses(async (kind) => {
      if (fail) {
        fail = false;
        throw new Error('boom');
      }
      return done(kind);
    }, log);
    await expect(passes.every15m()).rejects.toThrow('boom');
    await expect(passes.every15m()).resolves.toMatchObject({ kind: 'every15m' });
    await passes.idle();
  });

  it('WP-310c AC3 stop waits for a run-now pass in flight', async () => {
    const clock = new TestClock('2026-12-24T10:00:00.000Z');
    const { log } = recordingLog();
    const job = gatedJob();
    const passes = createHousekeepingPasses(job.run, log);
    const timers = startHousekeepingSchedules(passes, log, clock);
    const now = passes.daily();
    await flush();
    let stopped = false;
    const stopping = timers.stop().then(() => {
      stopped = true;
    });
    await flush();
    expect(stopped).toBe(false);
    job.release();
    await now;
    await stopping;
    expect(stopped).toBe(true);
  });
});
