// WP-310c (CR-037 decision point 2): an in-process caller gives the local worker a clock of its
// choosing and runs the housekeeping pass now.
import { randomUUID } from 'node:crypto';
import { parseAdapterEnv, SystemClock, TestClock } from '@spur/adapters-local';
import type { Artifact, Clock } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import { buildLocalRuntime, parseLocalWorkerEnv } from '../../src/local/index.ts';
import {
  demoSetup,
  dropSample,
  finishedRun,
  indexedInboundFiles,
  lineage,
  outboundFiles,
  silentLog,
  startDemoWorker,
  TENANT,
  waitFor,
} from './support.ts';

const HOUR = 60 * 60_000;

/** A clock one hour ahead of the wall clock, moving with it. */
const hourAhead: Clock = { now: () => new Date(Date.now() + HOUR) };

/** Names a clock offset or fake time variable could have. */
const CLOCK_VARIABLE = /CLOCK|OFFSET|FAKE_?TIME|TIME_?SHIFT|NOW/;

describe('local worker clock (WP-310c)', () => {
  it('WP-310c AC1 REQ-CON-006 a worker on a clock one hour ahead writes artifact times, runs and leases from it', async () => {
    const setup = await demoSetup();
    const runtime = await buildLocalRuntime('memory', setup.env, {
      logger: silentLog,
      clock: hourAhead,
    });
    expect(runtime.adapters.clock).toBe(hourAhead);
    const { tracking, search } = runtime.adapters;
    const leases: Artifact[] = [];
    const takeLease = tracking.takeLease.bind(tracking);
    vi.spyOn(tracking, 'takeLease').mockImplementation(async (...args) => {
      const leased = await takeLease(...args);
      if (leased !== null) leases.push(leased);
      return leased;
    });
    const from = Date.now() + HOUR;
    await startDemoWorker(setup, { runtime, housekeeping: false });

    await dropSample(setup);
    await waitFor(async () => ((await outboundFiles(setup)).length > 0 ? true : undefined));
    const [indexed] = await waitFor(async () => {
      const found = await indexedInboundFiles(search);
      return found.length > 0 ? found : undefined;
    });
    const file = await tracking.getArtifact(TENANT, indexed?.id ?? '');
    if (file === null) throw new Error('no inbound file');
    const run = await finishedRun(tracking, file.runId);
    const to = Date.now() + HOUR;

    const within = (iso: string | undefined) => {
      const at = Date.parse(iso ?? '');
      return at >= from && at <= to;
    };
    const all = [file, ...(await lineage(tracking, file.id))];
    expect(all.map((a) => a.stage)).toContain('sent');
    for (const artifact of all) {
      expect(within(artifact.createdAt), `${artifact.stage} createdAt`).toBe(true);
      expect(within(artifact.updatedAt), `${artifact.stage} updatedAt`).toBe(true);
    }
    expect(within(run.startedAt)).toBe(true);
    expect(within(run.endedAt)).toBe(true);
    // Every lease ends after the fake now, so not on the wall clock.
    expect(leases.length).toBeGreaterThan(0);
    for (const leased of leases) {
      expect(Date.parse(leased.leaseUntil ?? '')).toBeGreaterThan(from);
    }
  });

  it('WP-310c AC1 startLocalWorker builds its runtime on the clock option', async () => {
    const setup = await demoSetup();
    const clock = new TestClock('2026-06-01T10:00:00.000Z');
    const worker = await startDemoWorker(setup, { clock, housekeeping: false });
    expect(worker.runtime.adapters.clock).toBe(clock);
    expect(worker.runtime.adapters.tracking).toBeDefined();
    // The folder blob store presigns on it too.
    const url = new URL(await worker.runtime.adapters.blobs.presignGet('k', 60));
    expect(url.search).toContain(String(Date.parse('2026-06-01T10:01:00.000Z') / 1000));
  });

  it('WP-310c AC2 REQ-ACK-004 with the clock past ackDueAt, housekeeping.every15m marks the file overdue at once', async () => {
    const setup = await demoSetup();
    const clock = new TestClock('2026-06-01T10:00:00.000Z');
    const worker = await startDemoWorker(setup, { clock });
    const { tracking } = worker.runtime.adapters;
    const file = await tracking.createArtifact(TENANT, {
      id: randomUUID(),
      kind: 'file',
      direction: 'out',
      stage: 'sent',
      status: 'ok',
      runId: randomUUID(),
      editype: 'x12',
      ackState: 'expected',
      ackDueAt: '2026-06-01T10:30:00.000Z',
    });

    // Not due yet: the pass leaves it.
    expect(await worker.housekeeping.every15m()).toMatchObject({ overdue: 0 });
    expect((await tracking.getArtifact(TENANT, file.id))?.ackState).toBe('expected');

    clock.set('2026-06-01T10:31:00.000Z');
    expect(await worker.housekeeping.every15m()).toMatchObject({ kind: 'every15m', overdue: 1 });
    expect((await tracking.getArtifact(TENANT, file.id))?.ackState).toBe('overdue');
    expect(await worker.housekeeping.daily()).toMatchObject({ kind: 'daily' });
  });

  it('WP-310c housekeeping.every15m and .daily reject after stop', async () => {
    const setup = await demoSetup();
    const worker = await startDemoWorker(setup, { clock: new TestClock(), housekeeping: false });
    await worker.stop();
    await expect(worker.housekeeping.every15m()).rejects.toMatchObject({ code: 'INTERNAL' });
    await expect(worker.housekeeping.daily()).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('WP-310c AC4 without a clock option the runtime keeps the system clock', async () => {
    const setup = await demoSetup();
    const worker = await startDemoWorker(setup, { housekeeping: false });
    expect(worker.runtime.adapters.clock).toBeInstanceOf(SystemClock);
  });

  it('WP-310c no worker environment variable sets a clock offset', async () => {
    const env = {
      SPUR_RUNTIME: 'memory',
      SPUR_CLOCK_OFFSET_MS: '3600000',
      SPUR_FAKE_NOW: '2030-01-01T00:00:00.000Z',
    };
    const keys = [...Object.keys(parseLocalWorkerEnv(env)), ...Object.keys(parseAdapterEnv(env))];
    expect(keys.filter((k) => CLOCK_VARIABLE.test(k))).toEqual([]);
    const setup = await demoSetup({ SPUR_CLOCK_OFFSET_MS: '3600000' });
    const worker = await startDemoWorker(setup, { housekeeping: false });
    expect(Math.abs(worker.runtime.adapters.clock.now().getTime() - Date.now())).toBeLessThan(
      60_000,
    );
  });
});
