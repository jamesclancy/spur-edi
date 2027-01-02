// WP-309c: the local worker registers the snapshots' poll schedules with node-cron at start.
import { type CronScheduleStore, TestClock } from '@spur/adapters-local';
import { DEMO_IDS } from '@spur/db';
import { asDocumentJob } from '@spur/domain';
import { scheduleIdOf } from '@spur/engine';
import type { AdapterSet, CompiledConfig, Run } from '@spur/ports';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildLocalRuntime, demoConfig } from '../../src/local/index.ts';
import { recordingLog } from '../support.ts';
import {
  type DemoSetup,
  demoSetup,
  dropSample,
  memoryRuntime,
  silentLog,
  startDemoWorker,
  TENANT,
  waitFor,
} from './support.ts';

const CHANNEL = DEMO_IDS.channels.in;
const OTHER = '01940000-0000-7000-8000-0000000000aa';

/** The demo snapshot with its inbound folder polled on `cron`. */
function polledConfig(setup: DemoSetup, adapters: AdapterSet, cron: string): CompiledConfig {
  const config = demoConfig(setup.input, adapters.clock);
  return {
    ...config,
    channels: config.channels.map((c) =>
      c.id === CHANNEL
        ? { ...c, scheduleCron: cron, settings: { ...c.settings, minAgeSeconds: 0 } }
        : c,
    ),
  };
}

/** A setup whose folder watch does not see a dropped file during the test. */
const pollOnlySetup = () =>
  demoSetup({ SPUR_WATCH_STABLE_MS: '600000', SPUR_WATCH_RESCAN_MS: '600000' });

const cronStore = (adapters: AdapterSet) => adapters.schedules as CronScheduleStore;

async function scheduleRun(adapters: AdapterSet): Promise<Run> {
  return waitFor(async () => {
    const page = await adapters.tracking.listRuns(TENANT, { trigger: ['schedule'] });
    const run = page.items[0];
    return run !== undefined && run.status !== 'running' ? run : undefined;
  });
}

describe('startLocalWorker schedules (WP-309c)', () => {
  it('REQ-CH-002 WP-309c AC3 a channel cron upserts one schedule and its tick receives the file', async () => {
    const setup = await pollOnlySetup();
    const worker = await startDemoWorker(setup, {
      publishSnapshots: async (adapters) => {
        await adapters.configSnapshots.publish(
          TENANT,
          polledConfig(setup, adapters, '*/1 * * * *'),
        );
      },
    });
    const { adapters } = worker.runtime;
    const entries = cronStore(adapters).list();
    expect(entries.map((e) => e.id)).toEqual([scheduleIdOf(TENANT, CHANNEL)]);
    expect(entries[0]).toMatchObject({ cron: '*/1 * * * *', target: { artifactId: CHANNEL } });

    await dropSample(setup);
    // A fake tick: what node-cron sends to `ingest` when the minute turns.
    await adapters.queue.send('ingest', [entries[0]?.target ?? expect.unreachable()]);
    const run = await scheduleRun(adapters);
    expect(run).toMatchObject({ trigger: 'schedule', routeId: DEMO_IDS.route });
    expect((await adapters.tracking.getRunCounts(TENANT, run.id)).pending).toBe(0);
  });

  it('REQ-CH-002 WP-309c AC3 with a short cron, node-cron itself starts the schedule run', async () => {
    const setup = await pollOnlySetup();
    const worker = await startDemoWorker(setup, {
      publishSnapshots: async (adapters) => {
        // node-cron's optional seconds field: a tick every second.
        await adapters.configSnapshots.publish(
          TENANT,
          polledConfig(setup, adapters, '* * * * * *'),
        );
      },
    });
    await dropSample(setup);
    expect(await scheduleRun(worker.runtime.adapters)).toMatchObject({ trigger: 'schedule' });
  });

  it('REQ-CH-002 WP-309c AC4 a tenant whose sync throws is logged and skipped', async () => {
    const setup = await pollOnlySetup();
    const runtime = await memoryRuntime({
      ...setup,
      env: { ...setup.env, SPUR_WORKER_TENANTS: `${OTHER},${TENANT}` },
    });
    const store = cronStore(runtime.adapters);
    const upsert = store.upsert.bind(store);
    vi.spyOn(store, 'upsert').mockImplementation(async (id, ...rest) => {
      if (id === scheduleIdOf(OTHER, CHANNEL)) throw new Error('scheduler down');
      return upsert(id, ...rest);
    });
    const { log, lines } = recordingLog();
    await startDemoWorker(
      { ...setup, env: { ...setup.env, SPUR_WORKER_TENANTS: `${OTHER},${TENANT}` } },
      {
        runtime,
        log,
        publishSnapshots: async (adapters) => {
          const config = polledConfig(setup, adapters, '*/1 * * * *');
          await adapters.configSnapshots.publish(OTHER, { ...config, tenantId: OTHER });
          await adapters.configSnapshots.publish(TENANT, config);
        },
      },
    );
    expect(store.list().map((e) => e.id)).toEqual([scheduleIdOf(TENANT, CHANNEL)]);
    const failed = lines.filter((l) => l.message === 'worker.schedules_failed');
    expect(failed).toEqual([
      {
        level: 'warn',
        message: 'worker.schedules_failed',
        tenantId: OTHER,
        failedChannels: 1,
        channelIds: [CHANNEL],
        errorName: 'Error',
        code: 'INTERNAL',
      },
    ]);
  });

  it('REQ-CH-002 WP-309c a restarted worker on the same stores registers the schedules again', async () => {
    const setup = await pollOnlySetup();
    const runtime = await memoryRuntime(setup);
    const publishSnapshots = async (adapters: AdapterSet) => {
      await adapters.configSnapshots.publish(TENANT, polledConfig(setup, adapters, '*/1 * * * *'));
    };
    const first = await startDemoWorker(setup, { runtime, publishSnapshots });
    await first.stop();
    // The node-cron schedules die with a process; the tracking store keeps what was applied.
    await cronStore(runtime.adapters).close();
    await startDemoWorker(setup, { runtime, publishSnapshots: async () => {} });
    expect(
      cronStore(runtime.adapters)
        .list()
        .map((e) => e.id),
    ).toEqual([scheduleIdOf(TENANT, CHANNEL)]);
  });
});

describe('startLocalWorker stop on a shared runtime (WP-310d)', () => {
  it('REQ-CH-002 WP-310d AC1 stopping a worker on a shared runtime removes its schedules', async () => {
    const setup = await pollOnlySetup();
    const clock = new TestClock('2026-06-01T10:00:00.000Z');
    const runtime = await buildLocalRuntime('memory', setup.env, { logger: silentLog, clock });
    onTestFinished(() => runtime.close());
    const { adapters } = runtime;
    const ticks: string[] = [];
    const send = adapters.queue.send.bind(adapters.queue);
    vi.spyOn(adapters.queue, 'send').mockImplementation(async (queue, jobs) => {
      for (const job of jobs.map(asDocumentJob)) {
        if (queue === 'ingest' && job.artifactId === CHANNEL) ticks.push(job.tenantId);
      }
      return send(queue, jobs);
    });
    const polled = (tenantId: string) => async (a: AdapterSet) => {
      const config = polledConfig(setup, a, '* * * * * *');
      await a.configSnapshots.publish(tenantId, { ...config, tenantId });
    };
    const first = await startDemoWorker(setup, {
      runtime,
      housekeeping: false,
      publishSnapshots: polled(TENANT),
    });
    const second = await startDemoWorker(
      { ...setup, env: { ...setup.env, SPUR_WORKER_TENANTS: OTHER } },
      { runtime, housekeeping: false, publishSnapshots: polled(OTHER) },
    );
    expect(
      cronStore(adapters)
        .list()
        .map((e) => e.id)
        .sort(),
    ).toEqual([scheduleIdOf(TENANT, CHANNEL), scheduleIdOf(OTHER, CHANNEL)].sort());

    // Both tenants' channels are polled on the fake clock.
    clock.advance(1_000);
    await waitFor(async () => (ticks.includes(TENANT) && ticks.includes(OTHER) ? true : undefined));

    await first.stop();
    expect(
      cronStore(adapters)
        .list()
        .map((e) => e.id),
    ).toEqual([scheduleIdOf(OTHER, CHANNEL)]);
    ticks.length = 0;
    clock.advance(1_000);
    await waitFor(async () => (ticks.includes(OTHER) ? true : undefined));
    clock.advance(1_000);
    await waitFor(async () => (ticks.filter((t) => t === OTHER).length >= 2 ? true : undefined));
    expect(ticks).not.toContain(TENANT);
    await second.stop();
    expect(cronStore(adapters).list()).toEqual([]);
  });
});

describe('startLocalWorker after a partial schedule sync (WP-718)', () => {
  it('REQ-CH-002 WP-718 AC1 a sync that fails after two schedules records both and stop() removes them', async () => {
    const setup = await pollOnlySetup();
    const runtime = await memoryRuntime(setup);
    const store = cronStore(runtime.adapters);
    const extra = ['01940000-0000-7000-8000-0000000000b1', '01940000-0000-7000-8000-0000000000b2'];
    const upsert = store.upsert.bind(store);
    vi.spyOn(store, 'upsert').mockImplementation(async (id, ...rest) => {
      if (id === scheduleIdOf(TENANT, extra[1] ?? '')) throw new Error('scheduler down');
      return upsert(id, ...rest);
    });
    const { log, lines } = recordingLog();
    const worker = await startDemoWorker(setup, {
      runtime,
      log,
      housekeeping: false,
      publishSnapshots: async (adapters) => {
        const config = polledConfig(setup, adapters, '*/1 * * * *');
        const inbound = config.channels.find((c) => c.id === CHANNEL) ?? expect.unreachable();
        await adapters.configSnapshots.publish(TENANT, {
          ...config,
          channels: [
            ...config.channels,
            ...extra.map((id, i) => ({ ...inbound, id, code: `in-x${i}`, name: id })),
          ],
        });
      },
    });
    const added = [scheduleIdOf(TENANT, CHANNEL), scheduleIdOf(TENANT, extra[0] ?? '')];
    expect(
      store
        .list()
        .map((e) => e.id)
        .sort(),
    ).toEqual([...added].sort());
    expect(lines.filter((l) => l.message === 'worker.schedules_failed')).toEqual([
      {
        level: 'warn',
        message: 'worker.schedules_failed',
        tenantId: TENANT,
        failedChannels: 1,
        channelIds: [extra[1]],
        errorName: 'Error',
        code: 'INTERNAL',
      },
    ]);

    await worker.stop();
    expect(store.list()).toEqual([]);
  });
});

describe('startLocalWorker follows the snapshots (WP-858)', () => {
  const crons = (adapters: AdapterSet) =>
    cronStore(adapters)
      .list()
      .map((e) => e.cron);
  const until = (probe: () => boolean) => waitFor(async () => (probe() ? true : undefined), 5_000);

  it('REQ-CH-002 WP-858 AC1 a cron added, changed and removed while the worker runs takes effect', async () => {
    const setup = await pollOnlySetup();
    setup.env.SPUR_SCHEDULE_SYNC_MS = '20';
    const worker = await startDemoWorker(setup);
    const { adapters } = worker.runtime;
    expect(crons(adapters)).toEqual([]);
    const publish = (cron: string) =>
      adapters.configSnapshots.publish(TENANT, polledConfig(setup, adapters, cron));
    await publish('*/1 * * * *');
    await until(() => crons(adapters)[0] === '*/1 * * * *');
    await publish('*/2 * * * *');
    await until(() => crons(adapters)[0] === '*/2 * * * *');
    await adapters.configSnapshots.publish(TENANT, demoConfig(setup.input, adapters.clock));
    await until(() => crons(adapters).length === 0);
  });

  it('REQ-CH-002 WP-858 AC2 a failed schedule is tried again, logged once', async () => {
    const setup = await pollOnlySetup();
    setup.env.SPUR_SCHEDULE_SYNC_MS = '20';
    const runtime = await memoryRuntime(setup);
    const store = cronStore(runtime.adapters);
    const upsert = store.upsert.bind(store);
    let down = true;
    const spy = vi.spyOn(store, 'upsert').mockImplementation(async (...args) => {
      if (down) throw new Error('scheduler down');
      return upsert(...args);
    });
    const { log, lines } = recordingLog();
    await startDemoWorker(setup, {
      runtime,
      log,
      publishSnapshots: async (adapters) => {
        await adapters.configSnapshots.publish(
          TENANT,
          polledConfig(setup, adapters, '*/1 * * * *'),
        );
      },
    });
    await until(() => spy.mock.calls.length >= 3);
    expect(lines.filter((l) => l.message === 'worker.schedules_failed')).toHaveLength(1);
    down = false;
    await until(() => store.list().length === 1);
  });

  it('REQ-CH-002 WP-858 AC2 an outage that comes back after a recovery is logged again', async () => {
    const setup = await pollOnlySetup();
    setup.env.SPUR_SCHEDULE_SYNC_MS = '20';
    const runtime = await memoryRuntime(setup);
    const { log, lines } = recordingLog();
    await startDemoWorker(setup, { runtime, log });
    const { configSnapshots } = runtime.adapters;
    const failed = () => lines.filter((l) => l.message === 'worker.schedules_failed').length;
    for (const outage of [1, 2]) {
      const current = vi
        .spyOn(configSnapshots, 'current')
        .mockRejectedValue(new Error('snapshot down'));
      await until(() => failed() === outage);
      current.mockRestore();
      const healthy = vi.spyOn(configSnapshots, 'current');
      await until(() => healthy.mock.calls.length >= 2);
      healthy.mockRestore();
    }
  });

  it('REQ-CH-002 WP-858 AC4 stop() waits for a check in flight and removes what it added', async () => {
    const setup = await pollOnlySetup();
    setup.env.SPUR_SCHEDULE_SYNC_MS = '20';
    const runtime = await memoryRuntime(setup);
    const { adapters } = runtime;
    const store = cronStore(adapters);
    const upsert = store.upsert.bind(store);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spy = vi.spyOn(store, 'upsert').mockImplementation(async (...args) => {
      await held;
      return upsert(...args);
    });
    const worker = await startDemoWorker(setup, { runtime });
    await adapters.configSnapshots.publish(TENANT, polledConfig(setup, adapters, '*/1 * * * *'));
    await until(() => spy.mock.calls.length === 1);
    const stopping = worker.stop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await stopping;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(crons(adapters)).toEqual([]);
  });

  it('REQ-CH-002 WP-858 AC4 stop() removes schedules added while it ran and follows no more', async () => {
    const setup = await pollOnlySetup();
    setup.env.SPUR_SCHEDULE_SYNC_MS = '20';
    const runtime = await memoryRuntime(setup);
    const { adapters } = runtime;
    const worker = await startDemoWorker(setup, { runtime });
    await adapters.configSnapshots.publish(TENANT, polledConfig(setup, adapters, '*/1 * * * *'));
    await until(() => crons(adapters).length === 1);
    await worker.stop();
    expect(crons(adapters)).toEqual([]);
    await adapters.configSnapshots.publish(TENANT, polledConfig(setup, adapters, '*/2 * * * *'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(crons(adapters)).toEqual([]);
  });
});
