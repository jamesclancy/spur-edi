import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CronScheduleStore } from '@spur/adapters-local';
import type { StubMdnMode } from '@spur/channels';
import type { Database } from '@spur/db';
import { SpurError } from '@spur/domain';
import { scheduleIdOf } from '@spur/engine';
import {
  buildLocalRuntime,
  demoConfig,
  demoRouteInput,
  type LocalWorkerOptions,
} from '@spur/worker/local';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { mdnModeOf } from '../src/local/as2-mdn.ts';
import { failureOf, reasonOf } from '../src/local/child.ts';
import * as workerModule from '../src/local/worker.ts';

// WP-717: what `localWorkerStarter` hands to the WP-310 local worker, and what its stop leaves.

const TENANT = '01940000-0000-7000-8000-00000000717a';
const silent = { info() {}, warn() {}, error() {} };

/** The options `startLocalWorker` was called with; the real worker runs unless `fake` is set. */
const seen = vi.hoisted(() => ({
  options: [] as unknown[],
  fake: undefined as unknown,
  root: '',
}));
vi.mock('@spur/worker/local', async (importOriginal) => {
  const real = await importOriginal<typeof import('@spur/worker/local')>();
  return {
    ...real,
    startLocalWorker: async (env: Record<string, string>, options: LocalWorkerOptions) => {
      seen.options.push(options);
      return seen.fake ?? real.startLocalWorker(env, options);
    },
  };
});
/** The tenant's snapshot: the demo route, its inbound folder polled every second. */
vi.mock('@spur/config-compiler', async (importOriginal) => {
  const real = await importOriginal<typeof import('@spur/config-compiler')>();
  const {
    demoConfig: config,
    demoFolders: folders,
    demoRouteInput: input,
  } = await import('@spur/worker/local');
  return {
    ...real,
    publishTenantConfig: async (
      deps: Parameters<typeof real.publishTenantConfig>[0],
      tenantId: string,
    ) => {
      const route = { ...(await input(seen.root)), ...renamed(folders(seen.root)) };
      const compiled = config(route, deps.clock);
      await deps.snapshots.publish(tenantId, {
        ...compiled,
        tenantId,
        channels: compiled.channels.map((c) =>
          c.direction === 'in' ? { ...c, scheduleCron: '* * * * * *' } : c,
        ),
      });
      return {} as never;
    },
  };
});
const renamed = (f: { inbound: string; outbound: string }) => ({
  inboundFolder: f.inbound,
  outboundFolder: f.outbound,
});

describe('WP-717 the AS2 stub MDN mode through the worker option (Q-590)', () => {
  it('Q-590 WP-717 AC2 a scenario MDN mode reaches startLocalWorker as as2MdnMode; other connectors get positive', async () => {
    seen.options.length = 0;
    seen.fake = {
      runtime: { adapters: { clock: { now: () => new Date() } } },
      stop: async () => {},
    };
    onTestFinished(() => {
      seen.fake = undefined;
    });
    let modes: Record<string, StubMdnMode> = { 'c-1': 'negative' };
    const as2MdnMode = mdnModeOf(() => modes);
    await workerModule.localWorkerStarter({
      env: {},
      db: {} as Database,
      log: silent,
      runtime: { adapters: {} } as never,
      as2MdnMode,
    })(TENANT);
    const passed = (seen.options[0] as LocalWorkerOptions).as2MdnMode;
    expect(passed).toBe(as2MdnMode);
    expect(passed?.('c-1')).toBe('negative');
    expect(passed?.('c-2')).toBe('positive');
    // A mode set while the worker runs applies to its next send.
    modes = { 'c-1': 'none', 'c-2': 'failed' };
    expect([passed?.('c-1'), passed?.('c-2')]).toEqual(['none', 'failed']);
    // The runner no longer patches the stub's send method.
    expect(Object.keys(await import('../src/local/as2-mdn.ts'))).not.toContain(
      'installMdnOverride',
    );
  });
});

describe('WP-717 schedules at scenario end (backlog #310)', () => {
  it('REQ-CH-002 WP-717 AC6 removeTenantSchedules is gone; stop() still removes the tenant schedules from a shared runtime', async () => {
    expect(Object.keys(workerModule)).not.toContain('removeTenantSchedules');
    seen.root = await mkdtemp(join(tmpdir(), 'spur-holdout-b717-'));
    onTestFinished(() => rm(seen.root, { recursive: true, force: true }));
    const env = {
      SPUR_RUNTIME: 'memory',
      SPUR_BLOB_DIR: join(seen.root, 'blobs'),
      SPUR_WATCH_STABLE_MS: '50',
      SPUR_WATCH_RESCAN_MS: '200',
      SPUR_QUEUE_POLL_MS: '5',
      SPUR_QUEUE_VISIBILITY_SECONDS: '1',
    };
    const runtime = await buildLocalRuntime('memory', env, { logger: silent });
    onTestFinished(() => runtime.close());
    const store = runtime.adapters.schedules as CronScheduleStore;
    const route = await demoRouteInput(seen.root);
    const inbound = demoConfig(route, runtime.adapters.clock).channels.find(
      (c) => c.direction === 'in',
    );
    if (inbound === undefined) throw new Error('the demo route has no inbound channel');

    const worker = await workerModule.localWorkerStarter({
      env,
      db: {} as Database,
      log: silent,
      runtime,
    })(TENANT);
    expect(store.list().map((e) => e.id)).toContain(scheduleIdOf(TENANT, inbound.id));
    const removed = vi.spyOn(store, 'remove');
    await worker.stop();
    expect(store.list().map((e) => e.id)).not.toContain(scheduleIdOf(TENANT, inbound.id));
    // Removed once, by the worker's own stop: the runner removes none itself any more.
    expect(
      removed.mock.calls.filter(([id]) => id === scheduleIdOf(TENANT, inbound.id)),
    ).toHaveLength(1);
  });
});

describe('WP-717 the worker child read failure fields (backlog #305)', () => {
  it('WP-717 AC4 REQ-SEC-001 holdout.read_failed carries the code of a pg error and of an errno error, and no message', () => {
    const pg = Object.assign(new Error('terminating connection: secret detail'), {
      name: 'error',
      code: '57P01',
      severity: 'FATAL',
    });
    expect(failureOf(pg)).toEqual({ error: 'error', code: '57P01' });
    const errno = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
      code: 'ECONNREFUSED',
      errno: -111,
    });
    expect(failureOf(errno)).toEqual({ error: 'Error', code: 'ECONNREFUSED' });
    // A wrapped driver error (drizzle) gives its cause's code.
    expect(failureOf(new Error('Failed query: select 1', { cause: pg }))).toEqual({
      error: 'Error',
      code: '57P01',
    });
    // A Spur error is named by its catalogue code alone; nothing but a short code is logged.
    expect(failureOf(new SpurError('NOT_FOUND', 'no such thing'))).toEqual({ error: 'NOT_FOUND' });
    expect(failureOf(Object.assign(new Error('x'), { code: 'has spaces and /paths' }))).toEqual({
      error: 'Error',
    });
    expect(failureOf('thrown text')).toEqual({ error: 'unknown' });
    expect(reasonOf(errno)).toBe('Error ECONNREFUSED');
    expect(JSON.stringify([failureOf(pg), failureOf(errno)])).not.toMatch(/secret|127\.0\.0\.1/);
  });
});
