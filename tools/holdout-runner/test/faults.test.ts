import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import { AS2_STUB_MANIFEST, LocalAs2Transport } from '@spur/channels';
import { buildBundleArchive } from '@spur/domain';
import { startSimulatorService } from '@spur/partner-simulator/src/service.ts';
import { WebhookInbox } from '@spur/partner-simulator/src/webhook.ts';
import type { Artifact } from '@spur/ports';
import { describe, expect, it, onTestFinished } from 'vitest';
import { FEATURES } from '../src/features.ts';
import { mdnModeOf } from '../src/local/as2-mdn.ts';
import { spawnWorker } from '../src/local/child.ts';
import { type FaultProxy, startFaultProxy } from '../src/local/fault-proxy.ts';
import { type ApiInstance, type StackParts, stackOpener } from '../src/local/stack.ts';
import { createLocalTarget, type TenantWorker } from '../src/local/target.ts';
import type { TwinChannel, TwinDriver } from '../src/local/twins/driver.ts';
import { createHttpOutDriver } from '../src/local/twins/http-out.ts';
import { loadScenario, UsageError } from '../src/manifest.ts';
import { runScenario } from '../src/runner.ts';
import { runSteps, type StepEnv } from '../src/steps.ts';
import type { Session } from '../src/target.ts';
import { fakeTarget, tempRoot, v2, writeScenario } from './helpers.ts';

// WP-314n: worker and channel faults (CR-037 section 11), with in-process sockets and fakes.

// --- in-process sockets -----------------------------------------------------------------------

/** A twin stand-in: sends `payload` to each connection, then echoes what it receives. */
async function twinServer(
  payload: Buffer = Buffer.alloc(0),
): Promise<{ port: number; server: Server }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    if (payload.length > 0) socket.write(payload);
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  return { server, port: typeof address === 'object' && address !== null ? address.port : 0 };
}

async function proxyTo(port: number): Promise<FaultProxy> {
  const proxy = await startFaultProxy({ host: '127.0.0.1', port });
  onTestFinished(() => proxy.close());
  return proxy;
}

/** Connects, writes `send`, and collects what comes back until the connection ends or fails. */
function exchange(
  port: number,
  send: Buffer = Buffer.alloc(0),
  want = send.length,
): Promise<{ bytes: Buffer; error: boolean; ms: number }> {
  return new Promise((resolve) => {
    const begun = performance.now();
    const chunks: Buffer[] = [];
    let got = 0;
    let error = false;
    const socket: Socket = connect(port, '127.0.0.1');
    socket.on('connect', () => {
      if (send.length > 0) socket.write(send);
    });
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      got += chunk.length;
      if (got >= want) socket.end();
    });
    socket.on('error', () => {
      error = true;
    });
    socket.on('close', () =>
      resolve({ bytes: Buffer.concat(chunks), error, ms: performance.now() - begun }),
    );
  });
}

describe('the fault proxy (CR-037 section 11, WP-314n deliverable 2)', () => {
  it('WP-314n AC2 REQ-ENG-006 down refuses connections and drops open ones; clear lets them through again', async () => {
    const twin = await twinServer();
    const proxy = await proxyTo(twin.port);
    const hello = Buffer.from('hello twin');
    expect((await exchange(proxy.port, hello)).bytes.toString()).toBe('hello twin');

    // An open connection is dropped when the twin goes down.
    const open = connect(proxy.port, '127.0.0.1');
    open.on('error', () => {});
    await new Promise((resolve) => open.once('connect', resolve));
    const closed = new Promise((resolve) => open.once('close', resolve));
    proxy.set({ mode: 'down' });
    await closed;

    const refused = await exchange(proxy.port, hello);
    expect(refused.bytes.length).toBe(0);
    expect(refused.error).toBe(true);
    expect(proxy.stats.faulted).toBe(2);

    proxy.set({ mode: 'clear' });
    expect((await exchange(proxy.port, hello)).bytes.toString()).toBe('hello twin');
  });

  it('WP-314n AC3 REQ-CH-002 NFR-08 slow adds the latency and keeps every byte in order; a bandwidth cap stretches the transfer', async () => {
    const file = Buffer.from(Array.from({ length: 4000 }, (_, i) => i % 251));
    const twin = await twinServer(file);
    const proxy = await proxyTo(twin.port);
    proxy.set({ mode: 'slow', latencyMs: 200 });
    const slow = await exchange(proxy.port, Buffer.alloc(0), file.length);
    expect(slow.bytes.equals(file)).toBe(true);
    expect(slow.ms).toBeGreaterThanOrEqual(190);

    proxy.set({ mode: 'slow', latencyMs: 0, bytesPerSecond: 8000 });
    const capped = await exchange(proxy.port, Buffer.alloc(0), file.length);
    expect(capped.bytes.equals(file)).toBe(true);
    // 4000 bytes at 8000 bytes per second: about half a second.
    expect(capped.ms).toBeGreaterThanOrEqual(400);
  });

  it('WP-314n AC3 cut drops a connection after afterBytes, mid-download; the twin keeps the file and the next connection after clear gets it whole', async () => {
    const file = Buffer.alloc(64 * 1024, 7);
    const twin = await twinServer(file);
    const proxy = await proxyTo(twin.port);
    proxy.set({ mode: 'cut', afterBytes: 1000 });
    const cut = await exchange(proxy.port, Buffer.alloc(0), file.length);
    expect(cut.bytes.length).toBeLessThanOrEqual(1000);
    expect(cut.error).toBe(true);
    proxy.set({ mode: 'clear' });
    const whole = await exchange(proxy.port, Buffer.alloc(0), file.length);
    expect(whole.bytes.equals(file)).toBe(true);
  });

  it('WP-314n a clear while slow bytes are on their way does not overtake them; close drops everything and is safe twice', async () => {
    const twin = await twinServer();
    const proxy = await proxyTo(twin.port);
    proxy.set({ mode: 'slow', latencyMs: 150 });
    const socket = connect(proxy.port, '127.0.0.1');
    const chunks: Buffer[] = [];
    socket.on('data', (c: Buffer) => chunks.push(c));
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.write('first-');
    await new Promise((resolve) => setTimeout(resolve, 20));
    proxy.set({ mode: 'clear' });
    socket.write('second');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(Buffer.concat(chunks).toString()).toBe('first-second');
    const closed = new Promise((resolve) => socket.once('close', resolve));
    await proxy.close();
    await proxy.close();
    await closed;
  });
});

// --- loading ----------------------------------------------------------------------------------

function bundleWith(channels: { code: string; type: string; direction?: string }[]): Uint8Array {
  return buildBundleArchive(
    {
      partners: [],
      partnerGroups: [],
      envelopeProfiles: [],
      channels: channels.map((c) => ({
        direction: 'in',
        ...c,
        name: c.code,
        settings: {},
        scheduleCron: null,
        timezone: 'UTC',
        filenameTemplate: null,
        archive: false,
        active: true,
      })),
      routes: [],
      rules: [],
      grammars: [],
      mappings: [],
      codeLists: [],
    },
    {
      bundleId: '0190a8f0-0000-7000-8000-000000000001',
      sourceTenant: 't',
      sourceEnv: 'dev',
      exportedAt: '2026-12-24T00:00:00.000Z',
      scope: 'all',
    },
  ).bytes;
}

const CHANNELS = [
  { code: 'in', type: 'sftp' },
  { code: 'bucket', type: 's3' },
  { code: 'post', type: 'http-out', direction: 'out' },
  { code: 'as2-out', type: 'as2', direction: 'out' },
  { code: 'as2-in', type: 'as2' },
  { code: 'ftp-in', type: 'ftp' },
  { code: 'mail', type: 'smtp', direction: 'out' },
  { code: 'dir', type: 'localdir' },
];
const PROXIED = { settings: { host: '{twin.host}', port: '{twin.port}' } };
const drop = { do: 'drop', channel: 'in', file: 'inbound/orders.edi' };

async function loadFaults(
  steps: Record<string, unknown>[],
  channels: Record<string, unknown> = {},
) {
  const root = await tempRoot();
  const folder = await writeScenario(root, 'faulty', v2({ steps: [drop, ...steps], channels }));
  await writeFile(join(folder, 'bundle.zip'), bundleWith(CHANNELS));
  return loadScenario(folder, 'A');
}

async function loadError(steps: Record<string, unknown>[], channels?: Record<string, unknown>) {
  const error = await loadFaults(steps, channels).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(UsageError);
  return (error as Error).message;
}

const fault = (channel: string, mode: string, more: Record<string, unknown> = {}) => ({
  do: 'fault',
  fault: 'channel',
  channel,
  mode,
  ...more,
});

describe('fault steps at load (WP-314n deliverable 4, exit 2)', () => {
  it('WP-314n a fault on a proxied channel bound to {twin.host} and {twin.port}, status on http-out, mdn on outbound as2 and worker faults load', async () => {
    const loaded = await loadFaults(
      [
        { do: 'fault', fault: 'worker', state: 'stopped' },
        { do: 'fault', fault: 'worker', state: 'running' },
        fault('in', 'down'),
        fault('in', 'slow', { latencyMs: 100, bytesPerSecond: 1000 }),
        fault('bucket', 'cut', { afterBytes: 10 }),
        fault('in', 'clear'),
        fault('post', 'status', { status: 503, times: 2 }),
        fault('post', 'clear'),
        fault('as2-out', 'mdn', { mdn: 'negative' }),
        fault('as2-out', 'clear'),
      ],
      { in: PROXIED, bucket: { settings: { endpoint: 'http://{twin.host}:{twin.port}' } } },
    );
    expect(loaded.manifest.format).toBe(2);
    expect(FEATURES['step fault']).toBe(true);
  });

  it('WP-314n a channel fault on a channel not bound through the proxy, status off http-out or mdn off outbound as2 is an invalid scenario', async () => {
    const prefix = 'Scenario faulty: invalid manifest';
    expect(await loadError([fault('in', 'down')])).toBe(
      `${prefix} (steps.1.channel: a channel fault needs host and port bound to {twin.host} and {twin.port})`,
    );
    expect(
      await loadError([fault('in', 'down')], { in: { settings: { host: '{twin.host}' } } }),
    ).toContain('needs host and port bound');
    expect(await loadError([fault('in', 'status', { status: 503 })], { in: PROXIED })).toBe(
      `${prefix} (steps.1.mode: status needs an http-out channel)`,
    );
    expect(await loadError([fault('post', 'status', { status: 101 })])).toBe(
      `${prefix} (steps.1.status: the HTTP twin answers 200 to 599)`,
    );
    expect(await loadError([fault('post', 'mdn', { mdn: 'none' })])).toBe(
      `${prefix} (steps.1.mode: mdn needs an outbound as2 channel)`,
    );
    expect(await loadError([fault('as2-in', 'mdn', { mdn: 'none' })])).toBe(
      `${prefix} (steps.1.mode: mdn needs an outbound as2 channel)`,
    );
    expect(await loadError([fault('post', 'down')])).toBe(
      `${prefix} (steps.1.mode: down is not available for type http-out)`,
    );
    expect(await loadError([fault('nope', 'clear')])).toBe(
      `${prefix} (steps.1.channel: names no channel of the bundle)`,
    );
  });

  it('WP-314n SPEC-Q-591 ftp, ftps and mail channel faults, and any localdir fault, are refused with the reason', async () => {
    expect(
      await loadError([fault('ftp-in', 'slow', { latencyMs: 5 })], { 'ftp-in': PROXIED }),
    ).toContain(
      'steps.1.channel: ftp and ftps channels have no proxy faults: their passive data connections are not proxied',
    );
    expect(await loadError([fault('mail', 'down')])).toContain(
      'steps.1.channel: smtp channels have no proxy faults yet',
    );
    expect(await loadError([fault('dir', 'clear')])).toContain(
      'steps.1.channel: localdir channels have no faults',
    );
  });
});

// --- steps ------------------------------------------------------------------------------------

function stepEnv(session: Partial<Session>, target?: 'local' | 'aws'): StepEnv {
  let now = 0;
  return {
    session: {
      tenantId: 't',
      outboundChannels: [],
      drop: async () => {},
      outbound: async () => [],
      artifacts: async () => [],
      close: async () => {},
      ...session,
    },
    file: async () => new Uint8Array(),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    pollMs: 10,
    deadline: 10_000,
    captures: new Map(),
    target,
  };
}

describe('fault steps (WP-314n deliverables 1 and 5)', () => {
  it('WP-314n CR-037 decision point 5 on --target aws a fault step fails with not available on target aws', async () => {
    const steps = [{ do: 'fault', fault: 'worker', state: 'stopped' }] as never;
    expect(await runSteps(stepEnv({ fault: async () => {} }, 'aws'), steps)).toEqual({
      step: 1,
      symptom: 'step 1 (fault): not available on target aws',
    });
  });

  it('WP-314n a fault step is handed to the session; a refused fault fails the step with its safe symptom', async () => {
    const seen: unknown[] = [];
    const step = { do: 'fault', fault: 'channel', channel: 'in', mode: 'down' };
    expect(
      await runSteps(stepEnv({ fault: async (s) => void seen.push(s) }, 'local'), [step] as never),
    ).toBeUndefined();
    expect(seen).toEqual([step]);
    const { SetupError } = await import('../src/target.ts');
    expect(
      await runSteps(
        stepEnv({
          fault: async () => {
            throw new SetupError('channel in is not bound through the fault proxy');
          },
        }),
        [step] as never,
      ),
    ).toEqual({
      step: 1,
      symptom: 'step 1 (fault): channel in is not bound through the fault proxy',
    });
    expect(await runSteps(stepEnv({}), [step] as never)).toMatchObject({
      symptom: 'step 1 (fault): faults are not available on this target',
    });
  });

  it('WP-314n the runner tells the target which channels faults name, and runs the fault steps', async () => {
    const root = await tempRoot();
    const folder = await writeScenario(
      root,
      'faulty',
      v2({
        steps: [drop, fault('in', 'slow', { latencyMs: 5 }), fault('in', 'clear')],
        channels: { in: PROXIED },
        expect: {},
      }),
    );
    await writeFile(join(folder, 'bundle.zip'), bundleWith(CHANNELS));
    const target = fakeTarget();
    const result = await runScenario(target, await loadScenario(folder, 'A'), { pollMs: 1 });
    expect(target.setups[0]?.faultChannels).toEqual(['in']);
    // The fake session has no faults: the step fails, naming why.
    expect(result.symptoms[0]).toBe('step 2 (fault): faults are not available on this target');
  });
});

// --- the worker fault -------------------------------------------------------------------------

function fakeParts() {
  const events: string[] = [];
  const envs: Record<string, string | undefined>[] = [];
  let n = 0;
  const api: ApiInstance = {
    base: 'http://127.0.0.1:4100',
    close: async () => void events.push('api stop'),
    artifacts: async (tenantId) => {
      events.push(`api read ${tenantId}`);
      return [{ id: 'from-api' } as Artifact];
    },
  };
  const parts: StackParts = {
    startApi: async () => api,
    async startWorker(env, tenantId) {
      const id = ++n;
      envs.push(env);
      events.push(`worker ${id} start ${tenantId}`);
      const worker: TenantWorker = {
        stop: async () => void events.push(`worker ${id} stop`),
        kill: async () => void events.push(`worker ${id} kill`),
        artifacts: async () => [{ id: `from-worker-${id}` } as Artifact],
        setAs2Mdn: async (modes) => void events.push(`worker ${id} mdn ${JSON.stringify(modes)}`),
      };
      return worker;
    },
    deleteQueues: async () => void events.push('delete'),
  };
  return { events, envs, parts };
}

describe('the worker fault (WP-314n deliverable 1)', () => {
  it('WP-314n AC1 REQ-ENG-003 stopped kills the worker, as a crash would, reads go through the API meanwhile, and running starts a new one for the tenant on the same queues; both idempotent', async () => {
    const fake = fakeParts();
    const stack = await stackOpener({ SPUR_SQS_ENDPOINT: 'http://sqs:9324' }, fake.parts)('tok');
    const worker = await stack.startWorker('tenant-1');
    expect(await worker.artifacts()).toEqual([{ id: 'from-worker-1' }]);
    await stack.setWorker?.('stopped');
    await stack.setWorker?.('stopped');
    expect(await worker.artifacts()).toEqual([{ id: 'from-api' }]);
    await stack.setWorker?.('running');
    await stack.setWorker?.('running');
    expect(await worker.artifacts()).toEqual([{ id: 'from-worker-2' }]);
    await worker.stop();
    await stack.close();
    expect(fake.events).toEqual([
      'worker 1 start tenant-1',
      'worker 1 kill',
      'api read tenant-1',
      'worker 2 start tenant-1',
      'worker 2 stop',
      'api stop',
      'delete',
    ]);
    expect(fake.envs[1]).toEqual(fake.envs[0]);
    expect(fake.envs[0]?.SPUR_SQS_DELIVER_URL).toBe(
      'http://sqs:9324/000000000000/spur-holdout-tok-deliver',
    );
    await expect(stack.setWorker?.('running')).rejects.toThrow('closed');
  });

  it('WP-314n a worker stopped by a fault when the scenario ends leaves nothing to stop; one restarted is stopped', async () => {
    const fake = fakeParts();
    const stack = await stackOpener({}, fake.parts)('tok');
    await stack.startWorker('tenant-1');
    await stack.setWorker?.('stopped');
    await stack.close();
    expect(fake.events).toEqual(['worker 1 start tenant-1', 'worker 1 kill', 'api stop', 'delete']);
  });

  it('WP-314n the worker handle forwards every other member to the worker running now, across a restart', async () => {
    const fake = fakeParts();
    let n = 0;
    const parts: StackParts = {
      ...fake.parts,
      async startWorker(env, tenantId, control) {
        const id = ++n;
        const base = await fake.parts.startWorker(env, tenantId, control);
        return Object.assign(base, { runs: async () => [`runs of worker ${id}`] });
      },
    };
    const stack = await stackOpener({}, parts)('tok');
    const handle = (await stack.startWorker('tenant-1')) as TenantWorker & {
      runs(): Promise<string[]>;
    };
    expect(await handle.runs()).toEqual(['runs of worker 1']);
    await stack.setWorker?.('stopped');
    await expect(handle.runs()).rejects.toThrow('the scenario worker is stopped');
    await stack.setWorker?.('running');
    expect(await handle.runs()).toEqual(['runs of worker 2']);
    await stack.close();
  });

  it('WP-314n AC5 an MDN mode reaches the running worker and is kept for the worker started after a stop', async () => {
    const fake = fakeParts();
    const stack = await stackOpener({}, fake.parts)('tok');
    await stack.startWorker('tenant-1');
    await stack.setAs2Mdn?.('c-0123456789abcdef0', 'negative');
    await stack.setWorker?.('stopped');
    await stack.setWorker?.('running');
    expect(fake.envs[1]?.SPUR_HOLDOUT_AS2_MDN).toBe('{"c-0123456789abcdef0":"negative"}');
    await stack.setAs2Mdn?.('c-0123456789abcdef0', undefined);
    expect(fake.events).toContain('worker 1 mdn {"c-0123456789abcdef0":"negative"}');
    expect(fake.events).toContain('worker 2 mdn {}');
    await stack.close();
  });

  it('WP-314n AC1 kill ends the worker child process with SIGKILL, and the MDN modes travel by environment and message', async () => {
    const script = new URL('./fixtures/worker-child/fake-child.ts', import.meta.url);
    const child = await spawnWorker(
      { ...process.env, SPUR_HOLDOUT_AS2_MDN: '{"c-1":"failed"}' },
      'mdn',
      { script },
    );
    expect(await child.artifacts()).toEqual([{ id: 'a1', mdn: { 'c-1': 'failed' } }]);
    await child.setAs2Mdn({ 'c-1': 'none' });
    expect(await child.artifacts()).toEqual([{ id: 'a1', mdn: { 'c-1': 'none' } }]);
    // The fake ignores SIGINT and only a stop message ends it otherwise: SIGKILL it is.
    await child.kill();
    expect(() => process.kill(child.pid as number, 0)).toThrow();
    await expect(child.artifacts()).rejects.toThrow('exited');
    await expect(child.setAs2Mdn({})).rejects.toThrow('exited');
    await child.stop();
  });
});

// --- channel faults in a local session --------------------------------------------------------

interface FakeApi {
  binds: Record<string, unknown>[];
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
}

type ApiChannel = Omit<TwinChannel, 'direction'> & { direction: string };

function fakeApi(channels: ApiChannel[]): FakeApi {
  const binds: Record<string, unknown>[] = [];
  const answers: Record<string, (v: Record<string, unknown>) => unknown> = {
    HoldoutUpload: () => ({
      createUpload: { uploadKey: 'uploads/k', url: 'http://blobs/put', headers: {} },
    }),
    HoldoutPreview: () => ({ previewConfigImport: { diffHash: 'h1' } }),
    HoldoutApply: () => ({ applyConfigImport: { run: { id: 'r1', status: 'OK' }, errors: [] } }),
    HoldoutChannels: () => ({ channels: channels.map((c) => ({ ...c, name: c.code })) }),
    HoldoutBind: (v) => {
      const input = v.input as { settings: Record<string, unknown> };
      binds.push(input.settings);
      return { upsertChannel: { channel: { settings: input.settings }, errors: [] } };
    },
  };
  return {
    binds,
    async fetch(url, init) {
      if (url === 'http://blobs/put') return new Response(null, { status: 200 });
      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      const op = /(?:query|mutation)\s+(\w+)/.exec(body.query)?.[1] ?? '';
      const answer = answers[op];
      if (answer === undefined)
        return Response.json({ errors: [{ extensions: { code: 'NOPE' } }] });
      return Response.json({ data: answer(body.variables) });
    },
  };
}

/** A twin driver that records the settings the runner reached the twin with. */
function recordingDriver(seen: string[]): TwinDriver {
  const at = (c: TwinChannel) => `${String(c.settings.host)}:${String(c.settings.port)}`;
  return {
    needsSecret: false,
    claimKey: (c) => `sftp://${at(c)}/${String(c.settings.inboundPath)}`,
    prepare: async (c) => void seen.push(`prepare ${at(c)}`),
    drop: async (c) => void seen.push(`drop ${at(c)}`),
    list: async () => [],
    clean: async () => {},
    close: async () => {},
    tokens: (c) => ({ host: String(c.settings.host), port: Number(c.settings.port) }),
  };
}

const sftpChannel = (port: number, folder: string): ApiChannel => ({
  id: `c-${folder}`,
  code: 'in',
  direction: 'IN',
  type: 'sftp',
  settings: { host: '127.0.0.1', port, inboundPath: `/upload/${folder}` },
});

describe('channel faults in a local session (WP-314n deliverables 2 to 4)', () => {
  it('WP-314n AC6 the product reaches a faulted channel through the scenario own proxy; the runner reaches the twin itself; a fault in one scenario leaves the one beside it alone', async () => {
    const twin = await twinServer();
    const sessions: Session[] = [];
    const binds: Record<string, unknown>[][] = [];
    const seen: string[][] = [];
    for (const folder of ['a', 'b']) {
      const api = fakeApi([sftpChannel(twin.port, folder)]);
      const mine: string[] = [];
      const target = createLocalTarget({
        apiUrl: 'http://api/graphql',
        fetch: api.fetch,
        createTenant: async () => ({ tenantId: `tenant-${folder}`, key: 'spur_key' }),
        startWorker: async () => ({ stop: async () => {}, artifacts: async () => [] }),
        twins: { sftp: () => recordingDriver(mine) },
      });
      sessions.push(
        await target.open({
          name: `faults-${folder}`,
          bundle: Buffer.from('zip'),
          secrets: {},
          channels: ['in'],
          bindings: { in: { settings: { host: '{twin.host}', port: '{twin.port}' } } },
          faultChannels: ['in'],
        }),
      );
      binds.push(api.binds);
      seen.push(mine);
    }
    const proxyPorts = binds.map((b) => Number(b[0]?.port));
    for (const port of proxyPorts) {
      expect(port).not.toBe(twin.port);
      expect((await exchange(port, Buffer.from('ping'))).bytes.toString()).toBe('ping');
    }
    expect(binds.map((b) => b[0]?.host)).toEqual(['127.0.0.1', '127.0.0.1']);
    // The runner prepares and drops on the twin, not through the proxy, so a fault never stops it.
    await sessions[0]?.fault?.({ do: 'fault', fault: 'channel', channel: 'in', mode: 'down' });
    await sessions[0]?.drop('in', 'x.edi', Buffer.from('x'));
    expect(seen[0]).toEqual([`prepare 127.0.0.1:${twin.port}`, `drop 127.0.0.1:${twin.port}`]);

    expect((await exchange(proxyPorts[0] as number, Buffer.from('ping'))).error).toBe(true);
    expect((await exchange(proxyPorts[1] as number, Buffer.from('ping'))).bytes.toString()).toBe(
      'ping',
    );
    await sessions[0]?.fault?.({ do: 'fault', fault: 'channel', channel: 'in', mode: 'clear' });
    expect((await exchange(proxyPorts[0] as number, Buffer.from('ping'))).bytes.toString()).toBe(
      'ping',
    );
    // Every fault ends with the scenario: its proxy is gone.
    await sessions[0]?.fault?.({ do: 'fault', fault: 'channel', channel: 'in', mode: 'down' });
    for (const s of sessions) await s.close();
    expect((await exchange(proxyPorts[0] as number, Buffer.from('ping'))).error).toBe(true);
  });

  it('WP-314n a fault on a channel without a proxy, or a worker fault on a stack without restarts, fails with a safe symptom', async () => {
    const api = fakeApi([sftpChannel(2222, 'c')]);
    const target = createLocalTarget({
      apiUrl: 'http://api/graphql',
      fetch: api.fetch,
      createTenant: async () => ({ tenantId: 'tenant-c', key: 'spur_key' }),
      startWorker: async () => ({ stop: async () => {}, artifacts: async () => [] }),
      twins: { sftp: () => recordingDriver([]) },
    });
    const session = await target.open({
      name: 'no-proxy',
      bundle: Buffer.from('zip'),
      secrets: {},
      channels: ['in'],
    });
    await expect(
      session.fault?.({ do: 'fault', fault: 'channel', channel: 'in', mode: 'down' }),
    ).rejects.toThrow('channel in is not bound through the fault proxy');
    await expect(
      session.fault?.({ do: 'fault', fault: 'worker', state: 'stopped' }),
    ).rejects.toThrow('worker faults are not available on this stack');
    await session.close();
  });
});

// --- status faults on the HTTP twin -----------------------------------------------------------

async function simulator(): Promise<string> {
  const s = await startSimulatorService({
    host: '127.0.0.1',
    port: 0,
    personas: [],
    webhooks: new WebhookInbox(),
    context: () => {
      throw new Error('no persona runs here');
    },
  });
  onTestFinished(() => s.close());
  return `http://127.0.0.1:${s.port}`;
}

describe('status faults on the http-out twin (WP-314n deliverable 3, WP-408c)', () => {
  it('WP-314n AC4 REQ-CH-009 status 503 times 2 answers the next two posts 503 and the third 200; only the delivery is an outbound file', async () => {
    const base = await simulator();
    const driver = createHttpOutDriver({ twinUrl: base });
    const channel: TwinChannel = {
      id: 'c1',
      code: 'post',
      direction: 'out',
      type: 'http-out',
      settings: { url: `${base}/capture/faults/a` },
    };
    const other = { ...channel, code: 'other', settings: { url: `${base}/capture/faults/b` } };
    await driver.statusFault?.set(channel, 503, 2);
    const post = (url: string, body: string) =>
      fetch(`${url}?filename=order.json`, { method: 'POST', body }).then((r) => r.status);
    expect(await post(String(other.settings.url), 'other')).toBe(200);
    expect(await post(String(channel.settings.url), 'try 1')).toBe(503);
    expect(await post(String(channel.settings.url), 'try 2')).toBe(503);
    expect(await post(String(channel.settings.url), 'try 3')).toBe(200);
    const files = await driver.list(channel, {});
    expect(files.map((f) => [f.name, Buffer.from(f.bytes).toString()])).toEqual([
      ['order.json', 'try 3'],
    ]);

    await driver.statusFault?.set(channel, 400);
    expect(await post(String(channel.settings.url), 'rejected')).toBe(400);
    expect(await post(String(channel.settings.url), 'rejected')).toBe(400);
    await driver.statusFault?.clear(channel);
    await driver.statusFault?.clear(channel);
    expect(await post(String(channel.settings.url), 'after clear')).toBe(200);
    expect((await driver.list(channel, {})).map((f) => Buffer.from(f.bytes).toString())).toEqual([
      'try 3',
      'after clear',
    ]);
    await driver.clean(channel, {});
    await driver.clean(other, {});
  });

  it('WP-717 AC5 REQ-CH-009 a status fault on /a does not apply to /a/b, nor /a to a channel on /ab', async () => {
    const base = await simulator();
    const driver = createHttpOutDriver({ twinUrl: base });
    const on = (code: string, path: string): TwinChannel => ({
      id: code,
      code,
      direction: 'out',
      type: 'http-out',
      settings: { url: `${base}/capture/exact/${path}` },
    });
    const [a, below, beside] = [on('a', 'a'), on('below', 'a/b'), on('beside', 'ab')];
    await driver.statusFault?.set(a, 503);
    const post = (channel: TwinChannel) =>
      fetch(String(channel.settings.url), { method: 'POST', body: 'x' }).then((r) => r.status);
    expect(await post(below)).toBe(200);
    expect(await post(beside)).toBe(200);
    expect(await post(a)).toBe(503);
    // A fault on the longer path leaves the shorter one alone, and each clears only its own.
    await driver.statusFault?.set(below, 400);
    expect([await post(a), await post(below)]).toEqual([503, 400]);
    await driver.statusFault?.clear(a);
    expect([await post(a), await post(below)]).toEqual([200, 400]);
    await driver.statusFault?.clear(below);
    expect(await post(below)).toBe(200);
    await fetch(`${base}/_captures?prefix=${encodeURIComponent('/capture/exact/')}`, {
      method: 'DELETE',
    });
  });

  it('WP-717 a partner simulator that predates WP-717 refuses ?path= with 400: the step says so, with no prefix fallback', async () => {
    const urls: string[] = [];
    const driver = createHttpOutDriver({
      twinUrl: 'http://twin.test',
      fetch: async (url) => {
        urls.push(String(url));
        return Response.json({ error: 'invalid behaviour query' }, { status: 400 });
      },
    });
    const channel: TwinChannel = {
      id: 'c1',
      code: 'post',
      direction: 'out',
      type: 'http-out',
      settings: { url: 'http://twin.test/capture/old/a' },
    };
    const refused =
      'channel post: the HTTP twin refused an exact-path status fault (the partner simulator may predate WP-717)';
    await expect(driver.statusFault?.set(channel, 503)).rejects.toThrow(refused);
    await expect(driver.statusFault?.clear(channel)).rejects.toThrow(refused);
    expect(urls.every((u) => u.includes('behaviour?path=') && !u.includes('prefix'))).toBe(true);
  });

  it('WP-314n every status fault ends when the session closes, also when the scenario failed', async () => {
    const base = await simulator();
    const channel: ApiChannel = {
      id: 'c1',
      code: 'post',
      direction: 'OUT',
      type: 'http-out',
      settings: { url: `${base}/capture/faults/end` },
    };
    const api = fakeApi([channel]);
    const target = createLocalTarget({
      apiUrl: 'http://api/graphql',
      fetch: async (url, init) =>
        String(url).startsWith(base) ? fetch(url, init) : api.fetch(String(url), init),
      createTenant: async () => ({ tenantId: 'tenant-h', key: 'spur_key' }),
      startWorker: async () => ({ stop: async () => {}, artifacts: async () => [] }),
      twins: { 'http-out': () => createHttpOutDriver({ twinUrl: base }) },
    });
    const session = await target.open({
      name: 'status',
      bundle: Buffer.from('zip'),
      secrets: {},
      channels: ['post'],
    });
    await session.fault?.({
      do: 'fault',
      fault: 'channel',
      channel: 'post',
      mode: 'status',
      status: 503,
    });
    const url = String(channel.settings.url);
    expect((await fetch(url, { method: 'POST', body: 'x' })).status).toBe(503);
    await session.close();
    expect((await fetch(url, { method: 'POST', body: 'y' })).status).toBe(200);
    const behaviours = (await (await fetch(`${base}/_captures/behaviour`)).json()) as {
      behaviours: unknown[];
    };
    expect(behaviours.behaviours).toEqual([]);
    await fetch(`${base}/_captures?prefix=${encodeURIComponent('/capture/faults/')}`, {
      method: 'DELETE',
    });
  });
});

// --- mdn faults on the AS2 stub ---------------------------------------------------------------

const TENANT = '0190a8f0-0000-7000-8000-00000000aa01';
const ARTIFACT = '0190a8f0-0000-7000-8000-00000000aa02';
const CONNECTOR = 'c-0123456789abcdef0';
const OUT_KEY = `t/${TENANT}/out/2026/12/25/0001/${ARTIFACT}`;

describe('mdn faults on the AS2 stub (WP-314n deliverable 3)', () => {
  it('WP-314n AC5 WP-717 AC2 REQ-ACK-005 Q-590 with mdn negative a send records one error CHANNEL_REJECTED event on the file, which stays sent; other connectors keep the stub answer', async () => {
    const clock = new TestClock('2026-12-25T10:00:00.000Z');
    const stubRoot = await mkdtemp(join(tmpdir(), 'spur-holdout-as2-'));
    onTestFinished(() => rm(stubRoot, { recursive: true, force: true }));
    const tracking = createMemoryTrackingStore({ clock });
    const blobs = new MemoryBlobStore({ clock });
    const warnings: string[] = [];
    const logger = { info() {}, warn: (event: string) => void warnings.push(event), error() {} };
    const startSend = LocalAs2Transport.prototype.startSend;
    await blobs.put(OUT_KEY, Buffer.from('UNB+...'), {
      tenantId: TENANT,
      artifactId: ARTIFACT,
      contentType: 'application/octet-stream',
    });
    await tracking.createArtifact(TENANT, {
      id: ARTIFACT,
      kind: 'file',
      direction: 'out',
      stage: 'sent',
      status: 'ok',
      runId: '0190a8f0-0000-7000-8000-0000000000f1',
      filename: 'INVOIC_1.edi',
      blob: { key: OUT_KEY },
    });
    let modes: Record<string, 'negative' | 'none'> = { [CONNECTOR]: 'negative' };
    // Q-590: the modes reach the stub as the worker's `as2MdnMode` option (`mdn` of the stub).
    const transport = new LocalAs2Transport({
      stubRoot,
      blobs,
      clock,
      logger,
      mdnEvents: { tracking, clock, logger },
      mdn: mdnModeOf(() => modes),
    });
    const hints = {
      tenantId: TENANT,
      artifactId: ARTIFACT,
      filename: 'INVOIC_1.edi',
      mdnExpected: true,
    };
    const transfer = await transport.startSend(CONNECTOR, OUT_KEY, hints);
    const events = (await tracking.listEvents(TENANT, ARTIFACT)).items;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: 'error',
      code: 'CHANNEL_REJECTED',
      data: { mdnStatus: 'negative' },
    });
    expect(await tracking.getArtifact(TENANT, ARTIFACT)).toMatchObject({
      status: 'ok',
      stage: 'sent',
    });
    const manifest = JSON.parse(
      await readFile(join(stubRoot, 'outbox', CONNECTOR, transfer, AS2_STUB_MANIFEST), 'utf8'),
    ) as { mdn: string };
    expect(manifest.mdn).toBe('negative');
    expect(await readdir(join(stubRoot, 'outbox', CONNECTOR, transfer))).toEqual([
      'INVOIC_1.edi',
      AS2_STUB_MANIFEST,
    ]);

    // `none`: no MDN at all; then a connector without a mode gets the stub's positive one.
    modes = { [CONNECTOR]: 'none' };
    await transport.startSend(CONNECTOR, OUT_KEY, hints);
    expect((await tracking.listEvents(TENANT, ARTIFACT)).items).toHaveLength(1);
    modes = {};
    await transport.startSend(CONNECTOR, OUT_KEY, hints);
    const after = (await tracking.listEvents(TENANT, ARTIFACT)).items;
    expect(after).toHaveLength(2);
    expect(after[1]).toMatchObject({ level: 'info', data: { mdnStatus: 'positive' } });

    // A send that expects no MDN cannot take the fault.
    modes = { [CONNECTOR]: 'negative' };
    await transport.startSend(CONNECTOR, OUT_KEY, { ...hints, mdnExpected: false });
    expect((await tracking.listEvents(TENANT, ARTIFACT)).items).toHaveLength(2);
    expect(warnings).toEqual([]);
    // The stub's own send method is never patched.
    expect(LocalAs2Transport.prototype.startSend).toBe(startSend);
  });
});
