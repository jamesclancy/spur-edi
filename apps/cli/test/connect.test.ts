import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEMO_CODES, DEMO_IDS, DEMO_SAMPLE_ORDERS } from '@spur/db';
import type { LogSink } from '@spur/engine';
import {
  buildLocalRuntime,
  demoConfig,
  demoFolders,
  demoRouteInput,
  type LocalRuntime,
  startLocalWorker,
} from '@spur/worker/local';
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { connectLocalStack, localRunTarget } from '../src/connect.ts';
import { main } from '../src/main.ts';
import type { ConnectRunTarget, RunTarget } from '../src/run.ts';

// WP-310d: `spur run` builds its channel registry with the AS2 stub folder of SPUR_AS2_STUB_DIR,
// as the local worker of `pnpm dev` does.

const TENANT = DEMO_IDS.tenant;
const CHANNEL = DEMO_IDS.channels.in;
const AS2_IN = {
  agreementId: 'a-00000000000000001',
  serverId: 's-00000000000000001',
  localProfileId: 'p-00000000000000001',
  partnerProfileId: 'p-00000000000000002',
  minAgeSeconds: 0,
};

const quiet: LogSink = { info() {}, warn() {}, error() {} };

function recordingLog() {
  const warns: { message: string; data: unknown }[] = [];
  const log: LogSink = {
    info() {},
    warn: (message, data) => {
      warns.push({ message, data });
    },
    error() {},
  };
  return { log, warns };
}

let input: Awaited<ReturnType<typeof demoRouteInput>>;
let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'spur-cli-connect-'));
  input = await demoRouteInput(root);
  return () => rm(root, { recursive: true, force: true });
});

/** The demo route on a memory runtime, its inbound channel turned into `type`. */
async function demoRuntime(type: 'as2' | 'localdir') {
  const dir = await mkdtemp(join(root, `${type}-`));
  const folders = demoFolders(dir);
  const env = {
    SPUR_RUNTIME: 'memory',
    SPUR_BLOB_DIR: join(dir, 'blobs'),
    SPUR_WORKER_TENANTS: TENANT,
    SPUR_QUEUE_POLL_MS: '5',
    // The watches see nothing during a test: only the manual run's poll receives the file.
    SPUR_WATCH_STABLE_MS: '600000',
    SPUR_WATCH_RESCAN_MS: '600000',
  };
  const runtime = await buildLocalRuntime('memory', env, { logger: quiet });
  onTestFinished(() => runtime.close());
  const config = demoConfig(
    { ...input, inboundFolder: folders.inbound, outboundFolder: folders.outbound },
    runtime.adapters.clock,
  );
  await runtime.adapters.configSnapshots.publish(TENANT, {
    ...config,
    channels: config.channels.map((c) =>
      c.id === CHANNEL && type === 'as2' ? { ...c, type, settings: AS2_IN } : c,
    ),
  });
  return { runtime, env, folders, dir };
}

/** A worker on the runtime, with its snapshot already there; stopped after the test. */
async function startWorker(runtime: LocalRuntime, env: Record<string, string>) {
  const worker = await startLocalWorker(env, {
    runtime,
    log: quiet,
    metrics: () => {},
    housekeeping: false,
    publishSnapshots: async () => {},
  });
  onTestFinished(() => worker.stop());
  return worker;
}

/** Writes `name` into `folder` with an old modification time, so a poll takes it at once. */
async function dropOld(folder: string, name: string) {
  await mkdir(folder, { recursive: true });
  const path = join(folder, name);
  await writeFile(path, DEMO_SAMPLE_ORDERS);
  const past = new Date(Date.now() - 60_000);
  await utimes(path, past, past);
}

async function spur(args: string[], target: RunTarget | ConnectRunTarget) {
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
    connect: typeof target === 'function' ? target : async () => target,
  });
  return { code, out, err };
}

/** The inbound files the search index holds for the run. */
async function filesOfRun(runtime: LocalRuntime, runId: string) {
  const page = await runtime.adapters.search.query(
    TENANT,
    {
      kind: 'file',
      direction: 'in',
      from: '2000-01-01T00:00:00.000Z',
      to: '2100-01-01T00:00:00.000Z',
    },
    { first: 50 },
  );
  return page.items.filter((d) => d.runId === runId).map((d) => d.filename);
}

describe('spur run with the AS2 stub (WP-310d)', () => {
  it('REQ-CH-010 Q-302 WP-310d AC3 spur run polls an as2-fed route through the stub inbox', async () => {
    const { runtime, env, dir } = await demoRuntime('as2');
    const stubRoot = join(dir, 'as2-stub');
    await mkdir(stubRoot);
    await dropOld(join(stubRoot, 'inbox', CHANNEL), 'orders.edi');
    const stubEnv = { ...env, SPUR_AS2_STUB_DIR: stubRoot };
    await startWorker(runtime, stubEnv);
    const { log, warns } = recordingLog();
    const target = await localRunTarget(runtime, stubEnv, log);
    // The worker still uses the runtime: the command closes only the target's own clients.
    const result = await spur(['run', DEMO_CODES.route, '--tenant', TENANT, '--wait'], {
      ...target,
      close: async () => {},
    });
    expect(result.err).toBe('');
    expect(result.code).toBe(0);
    expect(warns).toEqual([]);
    const runId = /^run ([0-9a-f-]{36}) started/.exec(result.out)?.[1] ?? '';
    expect(await runtime.adapters.tracking.getRun(TENANT, runId)).toMatchObject({
      trigger: 'manual',
      routeId: DEMO_IDS.route,
      status: 'ok',
    });
    await runtime.indexer.idle();
    expect(await filesOfRun(runtime, runId)).toEqual(['orders.edi']);
  });

  it('REQ-CH-010 WP-310d AC4 with the stub folder missing, a localdir route still runs and the warning names no path', async () => {
    const { runtime, env, folders, dir } = await demoRuntime('localdir');
    const missing = join(dir, 'no-such-stub');
    const stubEnv = { ...env, SPUR_AS2_STUB_DIR: missing };
    await startWorker(runtime, stubEnv);
    await dropOld(folders.inbound, 'orders.edi');
    const { log, warns } = recordingLog();
    const target = await localRunTarget(runtime, stubEnv, log);
    expect(warns).toEqual([
      {
        message: 'worker.as2_stub_unavailable',
        data: { variable: 'SPUR_AS2_STUB_DIR', code: 'ENOENT' },
      },
    ]);
    expect(JSON.stringify(warns)).not.toContain(dir);
    const result = await spur(['run', DEMO_CODES.route, '--tenant', TENANT, '--wait'], {
      ...target,
      close: async () => {},
    });
    expect(result.err).toBe('');
    expect(result.code).toBe(0);
    const runId = /^run ([0-9a-f-]{36}) started/.exec(result.out)?.[1] ?? '';
    await runtime.indexer.idle();
    expect(await filesOfRun(runtime, runId)).toEqual(['orders.edi']);
  });

  it('REQ-CH-010 WP-310d AC4 with the stub folder missing, an as2-fed route is refused as before', async () => {
    const { runtime, env, dir } = await demoRuntime('as2');
    const target = await localRunTarget(
      runtime,
      { ...env, SPUR_AS2_STUB_DIR: join(dir, 'no-such-stub') },
      quiet,
    );
    const result = await spur(['run', DEMO_CODES.route, '--tenant', TENANT], {
      ...target,
      close: async () => {},
    });
    expect(result.err).toMatch(/did not start: CONFIG_INVALID/);
    expect(result.code).toBe(1);
  });
});

describe('spur run warnings (WP-718)', () => {
  /** A target on a runtime whose stub folder is missing, so connecting warns once. */
  async function warningTarget() {
    const { runtime, env, folders, dir } = await demoRuntime('localdir');
    const stubEnv = { ...env, SPUR_AS2_STUB_DIR: join(dir, 'no-such-stub') };
    await startWorker(runtime, stubEnv);
    await dropOld(folders.inbound, 'orders.edi');
    const connect: ConnectRunTarget = async (log) => ({
      ...(await localRunTarget(runtime, stubEnv, log)),
      close: async () => {},
    });
    return { connect, dir };
  }

  it('REQ-CON-008 WP-718 AC2 spur run prints a connect warning as one readable line on stderr', async () => {
    const { connect, dir } = await warningTarget();
    const result = await spur(['run', DEMO_CODES.route, '--tenant', TENANT, '--wait'], connect);
    expect(result.err).toBe('warning: worker.as2_stub_unavailable (ENOENT)\n');
    expect(result.err).not.toContain(dir);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/^run [0-9a-f-]{36} started\n/);
  });

  it('REQ-CON-008 WP-718 AC2 with --json spur run prints the warning as one JSON line', async () => {
    const { connect, dir } = await warningTarget();
    const result = await spur(['run', DEMO_CODES.route, '--tenant', TENANT, '--json'], connect);
    expect(result.code).toBe(0);
    const lines = result.err.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('');
    expect(JSON.parse(lines[0] ?? '')).toEqual({
      level: 'warn',
      message: 'worker.as2_stub_unavailable',
      variable: 'SPUR_AS2_STUB_DIR',
      code: 'ENOENT',
    });
    expect(result.err).not.toContain(dir);
  });

  it('REQ-CON-008 WP-718 AC2 a warning without a code is printed without the parentheses', async () => {
    const { runtime, env } = await demoRuntime('localdir');
    const target = await localRunTarget(runtime, env, quiet);
    const result = await spur(['run', 'no-such-route', '--tenant', TENANT], async (log) => {
      log.warn('worker.something_odd', {});
      return { ...target, close: async () => {} };
    });
    expect(result.err.split('\n')[0]).toBe('warning: worker.something_odd');
    expect(result.code).toBe(2);
  });
});

describe('connectLocalStack (WP-718)', () => {
  it('REQ-CON-008 WP-718 AC3 when a step after the runtime opened fails, the runtime is closed', async () => {
    const { runtime, env } = await demoRuntime('localdir');
    const close = vi.spyOn(runtime, 'close');
    const buildRuntime = vi.fn(async () => runtime);
    // An empty stub folder fails the worker's schema: the step after the runtime opened throws.
    const error = await connectLocalStack({ ...env, SPUR_AS2_STUB_DIR: '' }, quiet, {
      buildRuntime,
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'CONFIG_INVALID' });
    expect(buildRuntime).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('REQ-CON-008 WP-718 AC3 when connecting succeeds, the runtime stays open until the target closes', async () => {
    const { runtime, env } = await demoRuntime('localdir');
    const close = vi.spyOn(runtime, 'close');
    const target = await connectLocalStack(env, quiet, { buildRuntime: async () => runtime });
    expect(close).not.toHaveBeenCalled();
    await target.close();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
