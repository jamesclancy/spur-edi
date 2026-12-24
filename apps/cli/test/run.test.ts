import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEMO_CODES, DEMO_IDS, DEMO_SAMPLE_ORDERS } from '@spur/db';
import { SpurError } from '@spur/domain';
import {
  buildLocalRuntime,
  demoConfig,
  demoFolders,
  demoRouteInput,
  startLocalWorker,
} from '@spur/worker/local';
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { runTargetOf } from '../src/connect.ts';
import { main } from '../src/main.ts';
import type { RunTarget } from '../src/run.ts';

// `spur run` against a local worker on memory adapters with the dev seed's demo route.

const quiet = { info() {}, warn() {}, error() {} };
let input: Awaited<ReturnType<typeof demoRouteInput>>;
let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'spur-cli-run-'));
  input = await demoRouteInput(root);
  return () => rm(root, { recursive: true, force: true });
});

async function demoTarget(): Promise<{
  target: RunTarget;
  closed: () => boolean;
  folders: ReturnType<typeof demoFolders>;
}> {
  const folders = demoFolders(await mkdtemp(join(root, 'run-')));
  const worker = await startLocalWorker(
    {
      SPUR_RUNTIME: 'memory',
      SPUR_BLOB_DIR: join(root, 'blobs'),
      SPUR_WORKER_TENANTS: DEMO_IDS.tenant,
      SPUR_QUEUE_POLL_MS: '5',
    },
    {
      log: quiet,
      metrics: () => {},
      publishSnapshots: async (adapters) => {
        const config = demoConfig(
          { ...input, inboundFolder: folders.inbound, outboundFolder: folders.outbound },
          adapters.clock,
        );
        await adapters.configSnapshots.publish(DEMO_IDS.tenant, config);
      },
    },
  );
  onTestFinished(() => worker.stop());
  let closed = false;
  const { tracking, configSnapshots } = worker.runtime.adapters;
  return {
    target: {
      runs: worker.runs,
      tracking,
      configSnapshots,
      close: async () => {
        closed = true;
      },
    },
    closed: () => closed,
    folders,
  };
}

async function spur(args: string[], target?: RunTarget) {
  let out = '';
  let err = '';
  const code = await main(args, {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
    cwd: root,
    pollMs: 10,
    connect: async () => {
      if (target === undefined) throw new Error('no target');
      return target;
    },
  });
  return { code, out, err };
}

describe('spur run (WP-310)', () => {
  it('AC3 section 8 manual: --file submits a file and with --wait prints the final counts and exits 0', async () => {
    const { target, closed } = await demoTarget();
    await writeFile(join(root, 'orders.edi'), DEMO_SAMPLE_ORDERS);
    const result = await spur(
      ['run', '--file', 'orders.edi', '--channel', DEMO_CODES.in, '--wait'],
      target,
    );
    expect(result.err).toBe('');
    expect(result.out).toMatch(
      /^run [0-9a-f-]{36} started\nrun [0-9a-f-]{36} ok: pending 0, ok 4, error 0\n$/,
    );
    expect(result.code).toBe(0);
    expect(closed()).toBe(true);
  });

  it('AC3 section 8 manual: a file that fails parsing makes it exit 1', async () => {
    const { target } = await demoTarget();
    await writeFile(join(root, 'broken.edi'), 'this is not EDIFACT\n');
    const result = await spur(
      ['run', '--file', 'broken.edi', '--channel', DEMO_CODES.in, '--tenant', 'acme', '--wait'],
      target,
    );
    expect(result.out).toMatch(/run [0-9a-f-]{36} error: pending 0, ok 0, error 1\n$/);
    expect(result.code).toBe(1);
  });

  it('WP-310 without --wait it prints the run id and exits 0 at once', async () => {
    const { target } = await demoTarget();
    await writeFile(join(root, 'orders.edi'), DEMO_SAMPLE_ORDERS);
    const result = await spur(['run', '--file', 'orders.edi', '--channel', DEMO_CODES.in], target);
    expect(result.out).toMatch(/^run [0-9a-f-]{36} started\n$/);
    expect(result.code).toBe(0);
  });

  it('WP-309d AC9 section 8 manual: spur run <routeCode> polls the route and with --wait prints the final counts', async () => {
    const { target, folders } = await demoTarget();
    const path = join(folders.inbound, 'orders.edi');
    await writeFile(path, DEMO_SAMPLE_ORDERS);
    // Older than the channel's minimum age, so the poll picks it up.
    const old = new Date(Date.now() - 3_600_000);
    await utimes(path, old, old);
    const result = await spur(
      ['run', DEMO_CODES.route, '--tenant', DEMO_IDS.tenant, '--wait'],
      target,
    );
    expect(result.err).toBe('');
    expect(result.out).toMatch(
      /^run ([0-9a-f-]{36}) started\nrun \1 ok: pending 0, ok 4, error 0\n$/,
    );
    expect(result.code).toBe(0);
    const runId = /^run ([0-9a-f-]{36})/.exec(result.out)?.[1] ?? '';
    expect(await target.tracking.getRun(DEMO_IDS.tenant, runId)).toMatchObject({
      trigger: 'manual',
      routeId: DEMO_IDS.route,
    });
  });

  it('WP-309d AC9 spur run <routeCode> without --wait prints the run id at once', async () => {
    const { target } = await demoTarget();
    const result = await spur(['run', DEMO_CODES.route, '--tenant', DEMO_IDS.tenant], target);
    expect(result.out).toMatch(/^run [0-9a-f-]{36} started\n$/);
    expect(result.code).toBe(0);
  });

  it('WP-310 a route run that cannot start exits 1 with the reason', async () => {
    const { target } = await demoTarget();
    const refusing: RunTarget = {
      ...target,
      runs: {
        ...target.runs,
        runRoute: async () => {
          throw new SpurError(
            'CONFIG_INVALID',
            'The route has no inbound channel that can be polled',
          );
        },
      },
    };
    const result = await spur(['run', DEMO_CODES.route, '--tenant', DEMO_IDS.tenant], refusing);
    expect(result.err).toMatch(/did not start: CONFIG_INVALID/);
    expect(result.code).toBe(1);
  });

  it('WP-310 unknown codes and files are usage errors, exit 2', async () => {
    const { target } = await demoTarget();
    expect((await spur(['run', 'NOPE'], target)).code).toBe(2);
    const missing = await spur(
      ['run', '--file', 'missing.edi', '--channel', DEMO_CODES.in],
      target,
    );
    expect(missing).toMatchObject({ code: 2, err: expect.stringContaining('cannot read') });
    const channel = await spur(['run', '--file', 'orders.edi', '--channel', 'nope'], target);
    expect(channel).toMatchObject({ code: 2, err: expect.stringContaining('code nope') });
  });

  it('WP-310 exit 2 for bad arguments, before contacting the stack', async () => {
    for (const args of [
      ['run'],
      ['run', 'A', 'B'],
      ['run', 'A', '--file', 'x'],
      ['run', '--file', 'x'],
      ['run', 'A', '--channel', 'c'],
      ['run', 'A', '--tenant', 'initech'],
      ['run', 'A', '--timeout', '0'],
      ['run', 'A', '--bogus'],
    ]) {
      const result = await spur(args);
      expect(result.code, args.join(' ')).toBe(2);
      expect(result.err).toContain('Usage: spur run');
    }
    expect(await spur(['run', '--help'])).toMatchObject({
      code: 0,
      out: expect.stringContaining('--wait'),
    });
  });

  it('WP-310 --wait gives up after --timeout and exits 1', async () => {
    const { target } = await demoTarget();
    await writeFile(join(root, 'orders.edi'), DEMO_SAMPLE_ORDERS);
    const slow: RunTarget = {
      ...target,
      // A run that never ends.
      tracking: {
        ...target.tracking,
        getRun: async (tenantId, runId) => {
          const run = await target.tracking.getRun(tenantId, runId);
          return run === null ? null : { ...run, status: 'running' };
        },
      },
      runs: {
        ...target.runs,
        submitInbound: async (...args) => ({
          ...(await target.runs.submitInbound(...args)),
          status: 'running',
        }),
      },
    };
    const result = await spur(
      ['run', '--file', 'orders.edi', '--channel', DEMO_CODES.in, '--wait', '--timeout', '0.05'],
      slow,
    );
    expect(result).toMatchObject({ code: 1, err: expect.stringContaining('still running') });
  });
  it('WP-310 section 4 local topology: the run and inbound file of spur run --file reach the search index', async () => {
    const folders = demoFolders(await mkdtemp(join(root, 'index-')));
    const runtime = await buildLocalRuntime(
      'memory',
      { SPUR_RUNTIME: 'memory', SPUR_BLOB_DIR: join(root, 'blobs') },
      { logger: quiet },
    );
    const { adapters } = runtime;
    await adapters.configSnapshots.publish(
      DEMO_IDS.tenant,
      demoConfig(
        { ...input, inboundFolder: folders.inbound, outboundFolder: folders.outbound },
        adapters.clock,
      ),
    );
    await writeFile(join(root, 'orders.edi'), DEMO_SAMPLE_ORDERS);
    // No worker: only what the CLI process itself writes can reach the index.
    const result = await spur(
      ['run', '--file', 'orders.edi', '--channel', DEMO_CODES.in],
      runTargetOf(runtime),
    );
    expect(result.code).toBe(0);
    const runId = /^run ([0-9a-f-]{36}) started/.exec(result.out)?.[1];
    expect(runId).toBeDefined();
    // close() waited for the indexer, so the docs are there now.
    const page = await adapters.search.query(
      DEMO_IDS.tenant,
      { kind: 'file', from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' },
      { first: 10 },
    );
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ runId, direction: 'in', filename: 'orders.edi' });
    const run = await adapters.tracking.getRun(DEMO_IDS.tenant, runId ?? '');
    expect(run).toMatchObject({ id: runId, trigger: expect.anything() });
  });

  it('WP-310 a stack that cannot be reached exits 1 with the reason, not 2', async () => {
    let err = '';
    const code = await main(['run', '--file', 'orders.edi', '--channel', DEMO_CODES.in], {
      stdout() {},
      stderr: (t) => {
        err += t;
      },
      cwd: root,
      connect: async () => {
        throw new Error('the local stack did not answer: dynamodb (localhost:8000)');
      },
    });
    expect(code).toBe(1);
    expect(err).toContain('could not reach the local stack');
    expect(err).toContain('dynamodb');
    expect(err).not.toContain('Usage:');
  });

  it('WP-310 a tracking failure during --wait exits 1 with the reason and still closes', async () => {
    const { target, closed } = await demoTarget();
    await writeFile(join(root, 'orders.edi'), DEMO_SAMPLE_ORDERS);
    const broken: RunTarget = {
      ...target,
      tracking: {
        // The memory store is a class: its methods are not own properties to spread.
        getRun: (tenantId, runId) => target.tracking.getRun(tenantId, runId),
        getRunCounts: async () => {
          throw new Error('tracking table unreachable');
        },
      },
    };
    const result = await spur(
      ['run', '--file', 'orders.edi', '--channel', DEMO_CODES.in, '--wait'],
      broken,
    );
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/could not read run [0-9a-f-]{36}: tracking table unreachable/);
    expect(closed()).toBe(true);
  });
});

describe('spur run <routeCode> with the local registry (WP-309e)', () => {
  /** A memory runtime with the demo route, its inbound channel turned into `type`. */
  async function routeTarget(type: string) {
    const folders = demoFolders(await mkdtemp(join(root, `registry-${type}-`)));
    const runtime = await buildLocalRuntime(
      'memory',
      { SPUR_RUNTIME: 'memory', SPUR_BLOB_DIR: join(root, 'blobs') },
      { logger: quiet },
    );
    const { adapters } = runtime;
    const config = demoConfig(
      { ...input, inboundFolder: folders.inbound, outboundFolder: folders.outbound },
      adapters.clock,
    );
    await adapters.configSnapshots.publish(DEMO_IDS.tenant, {
      ...config,
      channels: config.channels.map((c) =>
        c.id === DEMO_IDS.channels.in && type !== 'localdir' ? { ...c, type, settings: {} } : c,
      ),
    });
    return runtime;
  }

  async function runsOf(runtime: Awaited<ReturnType<typeof routeTarget>>) {
    const { items } = await runtime.adapters.tracking.listRuns(DEMO_IDS.tenant, {});
    return items;
  }

  it('REQ-API-009 Q-300 WP-309e AC6 an http-in-only route exits 1 with CONFIG_INVALID and writes no run', async () => {
    const runtime = await routeTarget('http-in');
    const result = await spur(
      ['run', DEMO_CODES.route, '--tenant', DEMO_IDS.tenant],
      runTargetOf(runtime),
    );
    expect(result.err).toMatch(/did not start: CONFIG_INVALID/);
    expect(result.code).toBe(1);
    expect(await runsOf(runtime)).toEqual([]);
  });

  it('REQ-API-009 WP-309e AC6 a localdir route starts its manual run', async () => {
    const runtime = await routeTarget('localdir');
    const result = await spur(
      ['run', DEMO_CODES.route, '--tenant', DEMO_IDS.tenant],
      runTargetOf(runtime),
    );
    expect(result.err).toBe('');
    expect(result.out).toMatch(/^run [0-9a-f-]{36} started\n$/);
    expect(result.code).toBe(0);
    expect(await runsOf(runtime)).toEqual([
      expect.objectContaining({ trigger: 'manual', routeId: DEMO_IDS.route }),
    ]);
  });
});
