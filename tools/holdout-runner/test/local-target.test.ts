import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Artifact } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { localTargetFromEnv } from '../src/local/env.ts';
import { createLocalTarget, type LocalTargetOptions } from '../src/local/target.ts';
import { createAs2Driver } from '../src/local/twins/as2.ts';
import type { TwinChannel, TwinDriver } from '../src/local/twins/driver.ts';
import { createFtpDriver } from '../src/local/twins/ftp.ts';
import { createSftpDriver } from '../src/local/twins/sftp.ts';
import { loadScenarios, UsageError } from '../src/manifest.ts';
import { runScenario, runScenarios } from '../src/runner.ts';
import { SetupError } from '../src/target.ts';
import { OUTPUT, SECRET_PAYLOAD, tempRoot, writeScenario } from './helpers.ts';
import { MemoryRemote, memoryFtp, memorySftp, stubSend } from './twin-stubs.ts';

interface Call {
  op: string;
  variables: Record<string, unknown>;
  auth?: string | null;
}

/** A fake API: answers each operation by name; records calls and the uploaded bundle. */
async function fakeApi(over: Record<string, (v: Record<string, unknown>) => unknown> = {}) {
  const root = await tempRoot();
  const folders = { in: join(root, 'in'), out: join(root, 'out'), acks: join(root, 'acks') };
  const calls: Call[] = [];
  const uploads: Buffer[] = [];
  let runPolls = 0;
  const answers: Record<string, (v: Record<string, unknown>) => unknown> = {
    HoldoutUpload: () => ({
      createUpload: { uploadKey: 'uploads/k', url: 'http://blobs/put', headers: { 'x-a': '1' } },
    }),
    HoldoutPreview: () => ({ previewConfigImport: { diffHash: 'h1' } }),
    HoldoutApply: () => ({
      applyConfigImport: { run: { id: 'r1', status: 'RUNNING' }, errors: [] },
    }),
    HoldoutRun: () => ({ run: { id: 'r1', status: ++runPolls > 1 ? 'OK' : 'RUNNING' } }),
    HoldoutChannels: () => ({
      channels: [
        {
          id: 'c1',
          code: 'in',
          direction: 'IN',
          type: 'localdir',
          settings: { folder: folders.in },
        },
        {
          id: 'c2',
          code: 'out',
          direction: 'OUT',
          type: 'localdir',
          settings: { folder: folders.out },
        },
        {
          id: 'c3',
          code: 'acks',
          direction: 'OUT',
          type: 'localdir',
          settings: { folder: folders.acks },
        },
        { id: 'c4', code: 'sftp-out', direction: 'OUT', type: 'sftp', settings: { host: 'h' } },
        { id: 'c6', code: 'mail-out', direction: 'OUT', type: 'smtp', settings: { host: 'h' } },
        {
          id: 'c5',
          code: 'other-in',
          direction: 'IN',
          type: 'localdir',
          settings: { folder: join(root, 'x') },
        },
      ],
    }),
    HoldoutSecret: () => ({ setChannelSecret: { errors: [] } }),
    ...over,
  };
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === 'http://blobs/put') {
      uploads.push(Buffer.from(init?.body as Buffer));
      return new Response(null, { status: 200 });
    }
    const body = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    const op = /(?:query|mutation)\s+(\w+)/.exec(body.query)?.[1] ?? '';
    calls.push({
      op,
      variables: body.variables,
      auth: new Headers(init?.headers).get('authorization'),
    });
    const answer = answers[op];
    if (answer === undefined) return Response.json({ errors: [{ extensions: { code: 'NOPE' } }] });
    const data = answer(body.variables);
    if (data instanceof Response) return data;
    return Response.json({ data });
  };
  const workers: string[] = [];
  const options: LocalTargetOptions = {
    apiUrl: 'http://api/graphql',
    fetch: fetchFn,
    createTenant: async () => ({ tenantId: 'tenant-1', key: 'spur_key' }),
    startWorker: async (tenantId) => {
      workers.push(`start ${tenantId}`);
      return {
        stop: async () => void workers.push(`stop ${tenantId}`),
        artifacts: async (): Promise<Artifact[]> => [
          artifact({ id: 'a1', channelId: 'c1', filename: 'orders.edi' }),
          artifact({
            id: 'a2',
            status: 'error',
            channelId: 'unknown',
            error: { code: 'MAPPING_FAILED', message: 'm', tenantCode: 'NO_PRICE' },
          }),
          artifact({ id: 'a3', kind: 'document' }),
        ],
      };
    },
  };
  return { root, folders, calls, uploads, workers, options };
}

function artifact(over: Partial<Artifact>): Artifact {
  return {
    tenantId: 'tenant-1',
    id: 'a',
    kind: 'file',
    direction: 'in',
    stage: 'received',
    status: 'ok',
    test: false,
    runId: 'r',
    parentIds: [],
    attempt: 1,
    ackState: 'none',
    version: 1,
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
    ...over,
  };
}

const setup = (over = {}) => ({
  name: 'orders',
  bundle: Buffer.from('zip bytes'),
  secrets: { out: { password: 'pw' } },
  channels: ['in', 'out'],
  ...over,
});

describe('local target (WP-314 deliverables, REQ-API-009)', () => {
  it('AC6 opens a fresh tenant, applies the bundle through upload, preview and apply, and stores secrets before any drop', async () => {
    const api = await fakeApi();
    const target = createLocalTarget(api.options);
    const session = await target.open(setup());
    expect(session.tenantId).toBe('tenant-1');
    expect(api.calls.map((c) => c.op)).toEqual([
      'HoldoutUpload',
      'HoldoutPreview',
      'HoldoutApply',
      'HoldoutRun',
      'HoldoutRun',
      'HoldoutChannels',
      'HoldoutSecret',
    ]);
    expect(api.calls.every((c) => c.auth === 'Bearer spur_key')).toBe(true);
    expect(api.uploads.map(String)).toEqual(['zip bytes']);
    expect(api.calls[2]?.variables).toEqual({ key: 'uploads/k', hash: 'h1' });
    expect(api.calls[6]?.variables).toEqual({ id: 'c2', secret: { password: 'pw' } });
    // The worker starts once the configuration is in place.
    expect(api.workers).toEqual(['start tenant-1']);
    expect(session.outboundChannels).toEqual(['acks', 'out']);

    await session.drop('in', 'orders.edi', Buffer.from('payload'));
    expect(await readdir(api.folders.in)).toEqual(['orders.edi']);
    await writeFile(join(api.folders.out, 'a.json'), '{}');
    await writeFile(join(api.folders.out, '.b.json.spur-tmp'), 'partial');
    await mkdir(join(api.folders.out, 'sub'));
    expect((await session.outbound('out')).map((f) => [f.name, String(f.bytes)])).toEqual([
      ['a.json', '{}'],
    ]);
    await expect(session.outbound('sftp-out')).rejects.toThrow('has no twin');

    const artifacts = await session.artifacts();
    expect(artifacts).toEqual([
      expect.objectContaining({
        kind: 'file',
        direction: 'in',
        status: 'ok',
        channel: 'in',
        filename: 'orders.edi',
        errorCode: undefined,
      }),
      expect.objectContaining({
        status: 'error',
        channel: undefined,
        errorCode: 'MAPPING_FAILED',
        tenantCode: 'NO_PRICE',
      }),
      expect.objectContaining({ kind: 'document', channel: undefined }),
    ]);

    await session.close();
    expect(api.workers).toEqual(['start tenant-1', 'stop tenant-1']);
    // The twins are emptied for the next run.
    expect(await readdir(api.folders.in)).toEqual([]);
    expect(await readdir(api.folders.out)).toEqual(['.b.json.spur-tmp', 'sub']);
    await target.close();
  });

  it('format setup failures name the step, never values', async () => {
    const cases: [Record<string, (v: Record<string, unknown>) => unknown>, object, string][] = [
      [
        {
          HoldoutApply: () => ({
            applyConfigImport: {
              run: null,
              errors: [{ code: 'CONFLICT', field: ['expectedDiffHash'] }],
            },
          }),
        },
        {},
        'applyConfigImport refused (CONFLICT at expectedDiffHash)',
      ],
      [
        { HoldoutApply: () => ({ applyConfigImport: { run: null, errors: [] } }) },
        {},
        'returned no run',
      ],
      [
        {
          HoldoutApply: () => ({
            applyConfigImport: { run: { id: 'r', status: 'ERROR' }, errors: [] },
          }),
        },
        {},
        'import ended with an error',
      ],
      [{ HoldoutRun: () => ({ run: null }) }, {}, 'import run is missing'],
      [
        { HoldoutPreview: () => ({ wrong: true }) },
        {},
        'HoldoutPreview returned an unexpected shape',
      ],
      [{ HoldoutPreview: undefined as never }, {}, 'HoldoutPreview failed (NOPE)'],
      [
        { HoldoutSecret: () => ({ setChannelSecret: { errors: [{ code: 'INVALID' }] } }) },
        {},
        'setChannelSecret for channel out refused (INVALID)',
      ],
      [{}, { secrets: { nope: {} } }, 'the bundle has no channel nope'],
      [{}, { channels: ['in', 'missing'] }, 'the bundle has no channel missing'],
      [
        {},
        { channels: ['in', 'mail-out'] },
        'channel mail-out: the local target has no twin for type smtp yet',
      ],
      [
        {},
        { channels: ['in', 'sftp-out'] },
        'channel sftp-out: the sftp twin settings are invalid',
      ],
      [
        {
          HoldoutUpload: () => ({
            createUpload: { uploadKey: 'k', url: 'http://blobs/fail', headers: null },
          }),
        },
        {},
        'uploading the bundle failed',
      ],
    ];
    for (const [over, extra, message] of cases) {
      const api = await fakeApi(over);
      const error = await createLocalTarget(api.options)
        .open(setup(extra))
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SetupError);
      expect((error as Error).message).toContain(message);
      expect(api.workers).toEqual([]);
    }
  });

  it('format a twin folder that is not empty, a failing tenant or worker, and a slow import fail the setup', async () => {
    const api = await fakeApi();
    await mkdir(api.folders.out, { recursive: true });
    await writeFile(join(api.folders.out, 'left-over.json'), '{}');
    await expect(createLocalTarget(api.options).open(setup())).rejects.toThrow(
      'channel out: the twin location is not empty',
    );

    const tenantFails = await fakeApi();
    await expect(
      createLocalTarget({ ...tenantFails.options, createTenant: undefined }).open(setup()),
    ).rejects.toThrow('creating the scenario tenant failed');
    const workerFails = await fakeApi();
    workerFails.options.startWorker = async () => {
      throw new Error('no queue');
    };
    await expect(createLocalTarget(workerFails.options).open(setup())).rejects.toThrow(
      'starting the worker',
    );

    const slow = await fakeApi({ HoldoutRun: () => ({ run: { id: 'r1', status: 'RUNNING' } }) });
    await expect(
      createLocalTarget({ ...slow.options, applyTimeoutMs: 1 }).open(setup()),
    ).rejects.toThrow('did not finish');
    const down = await fakeApi();
    down.options.fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    await expect(createLocalTarget(down.options).open(setup())).rejects.toThrow(
      'the API did not answer HoldoutUpload',
    );
    expect(await readFile(join(api.folders.out, 'left-over.json'), 'utf8')).toBe('{}');
  });
});

describe('parallel scenarios on the local target (Q-287 point 2, --concurrency)', () => {
  it('AC6 two concurrent scenarios that share twin folders run one after the other, never side by side', async () => {
    const api = await fakeApi();
    let tenants = 0;
    api.options.createTenant = async () => ({ tenantId: `tenant-${++tenants}`, key: 'spur_key' });
    const target = createLocalTarget(api.options);
    const first = await target.open(setup());
    let secondOpen = false;
    const opening = target.open(setup({ name: 'orders-b' })).then((s) => {
      secondOpen = true;
      return s;
    });
    // The second scenario's tenant is configured, but its worker waits for the shared twins.
    await new Promise((r) => setTimeout(r, 100));
    expect(secondOpen).toBe(false);
    expect(api.workers).toEqual(['start tenant-1']);

    // While the first runs, its output is its own: the second cannot see or remove it.
    await first.drop('in', 'a.edi', Buffer.from('a'));
    await writeFile(join(api.folders.out, 'a.json'), '{}');
    expect((await first.outbound('out')).map((f) => f.name)).toEqual(['a.json']);
    await first.close();

    const second = await opening;
    expect(api.workers).toEqual(['start tenant-1', 'stop tenant-1', 'start tenant-2']);
    // The first scenario's files are gone before the second starts watching.
    expect(await second.outbound('out')).toEqual([]);
    expect(await readdir(api.folders.in)).toEqual([]);
    await second.close();
    await target.close();
  });

  it('AC6 a scenario whose setup fails after it took the twins releases them', async () => {
    const api = await fakeApi();
    let starts = 0;
    const startWorker = api.options.startWorker as NonNullable<LocalTargetOptions['startWorker']>;
    api.options.startWorker = async (tenantId) => {
      if (++starts === 1) throw new Error('no queue');
      return startWorker(tenantId);
    };
    const target = createLocalTarget(api.options);
    await expect(target.open(setup())).rejects.toThrow('starting the worker');
    const session = await target.open(setup());
    await session.close();
    // A second close changes nothing, and the twins are free again.
    await session.close();
    await (await target.open(setup())).close();
  });
});

describe('per-scenario stacks on the local target (WP-314k, CR-037 section 4)', () => {
  /** The fake API's target with an `openStack` that records each stack's life. */
  async function isolated(over: { failStack?: boolean } = {}) {
    const api = await fakeApi();
    let tenants = 0;
    api.options.createTenant = async () => ({ tenantId: `tenant-${++tenants}`, key: 'spur_key' });
    const startWorker = api.options.startWorker as NonNullable<LocalTargetOptions['startWorker']>;
    const events: string[] = [];
    const urls: string[] = [];
    const fetchFn = api.options.fetch as NonNullable<LocalTargetOptions['fetch']>;
    let stacks = 0;
    const options: LocalTargetOptions = {
      ...api.options,
      apiUrl: undefined,
      startWorker: undefined,
      fetch: async (url, init) => {
        urls.push(url);
        return fetchFn(url === 'http://blobs/put' ? url : 'http://api/graphql', init);
      },
      openStack: async (token) => {
        if (over.failStack) throw new Error('ElasticMQ down');
        const n = ++stacks;
        events.push(`stack ${n} ${token.replace(/-[0-9a-f]{8}$/, '')}`);
        return {
          apiUrl: `http://127.0.0.1:${4100 + n}/graphql`,
          apiBase: `http://127.0.0.1:${4100 + n}`,
          startWorker: async (tenantId) => {
            events.push(`worker ${n} ${tenantId}`);
            return startWorker(tenantId);
          },
          close: async () => void events.push(`close ${n}`),
        };
      },
    };
    return { api, options, events, urls };
  }

  it('WP-314k AC3 each scenario talks to its own API instance, and its session names that instance', async () => {
    const t = await isolated();
    const target = createLocalTarget(t.options);
    const session = await target.open(setup());
    expect(session.apiBase).toBe('http://127.0.0.1:4101');
    expect(new Set(t.urls.filter((u) => u !== 'http://blobs/put'))).toEqual(
      new Set(['http://127.0.0.1:4101/graphql']),
    );
    expect(t.events).toEqual(['stack 1 orders', 'worker 1 tenant-1']);
    await session.close();
    // The worker stops before the stack closes; the stack closes once.
    expect(t.api.workers).toEqual(['start tenant-1', 'stop tenant-1']);
    expect(t.events).toEqual(['stack 1 orders', 'worker 1 tenant-1', 'close 1']);
    await target.close();
    expect(t.events.filter((e) => e.startsWith('close'))).toEqual(['close 1']);
  });

  it('WP-314k AC1 an artifact read that fails is tried again before it fails the scenario', async () => {
    const t = await isolated();
    let calls = 0;
    let failures = 2;
    const base = t.options.openStack as NonNullable<LocalTargetOptions['openStack']>;
    const target = createLocalTarget({
      ...t.options,
      openStack: async (token) => {
        const stack = await base(token);
        return {
          ...stack,
          startWorker: async (tenantId) => {
            const worker = await stack.startWorker(tenantId);
            return {
              ...worker,
              artifacts: async () => {
                calls++;
                if (failures-- > 0) throw new Error('search answered 503');
                return worker.artifacts();
              },
            };
          },
        };
      },
    });
    const session = await target.open(setup());
    expect((await session.artifacts()).length).toBe(3);
    expect(calls).toBe(3);
    failures = 3;
    await expect(session.artifacts()).rejects.toThrow('503');
    await session.close();
  });

  it('WP-314k AC4 a failed setup closes the scenario stack, and closing the target closes stacks still open', async () => {
    const t = await isolated();
    t.api.options.startWorker = undefined;
    const target = createLocalTarget({
      ...t.options,
      createTenant: async () => {
        throw new Error('db down');
      },
    });
    await expect(target.open(setup())).rejects.toThrow('creating the scenario tenant failed');
    expect(t.events).toEqual(['stack 1 orders', 'close 1']);

    const open = createLocalTarget(t.options);
    await open.open(setup({ name: 'left-open' }));
    // Ctrl-C: the runner closes the target while a session is still open.
    await open.close();
    expect(t.events.slice(2)).toEqual(['stack 2 left-open', 'worker 2 tenant-1', 'close 2']);

    const down = await isolated({ failStack: true });
    await expect(createLocalTarget(down.options).open(setup())).rejects.toThrow(
      'starting the API and queues of the scenario failed',
    );
    expect(() => createLocalTarget({ ...down.options, openStack: undefined })).toThrow(
      'needs openStack',
    );
  });
});

describe('Ctrl-C while scenario stacks open (WP-314k AC4, review of #268)', () => {
  /** An `openStack` whose stacks open only when `finish` is called. */
  function slowStacks() {
    const events: string[] = [];
    const waiting: Array<() => void> = [];
    const openStack: NonNullable<LocalTargetOptions['openStack']> = async (token) => {
      const name = token.replace(/-[0-9a-f]{8}$/, '');
      events.push(`open start ${name}`);
      await new Promise<void>((r) => waiting.push(r));
      events.push(`open done ${name}`);
      return {
        apiUrl: 'http://127.0.0.1:1/graphql',
        apiBase: 'http://127.0.0.1:1',
        startWorker: async () => {
          throw new Error('no worker');
        },
        close: async () => void events.push(`close ${name}`),
      };
    };
    const finish = () => {
      for (const r of waiting.splice(0)) r();
    };
    return { events, openStack, finish };
  }
  const options = (openStack: NonNullable<LocalTargetOptions['openStack']>) => ({
    openStack,
    createTenant: async () => {
      throw new Error('db down');
    },
  });

  it('WP-314k AC4 close waits for a stack still opening and closes it before it resolves', async () => {
    const s = slowStacks();
    const target = createLocalTarget(options(s.openStack));
    const opened = target.open(setup({ name: 'opening' }));
    const refused = expect(opened).rejects.toBeInstanceOf(SetupError);
    await new Promise((r) => setTimeout(r, 5));
    let closed = false;
    const closing = target.close().then(() => {
      closed = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    // The queues are still being created: close must not resolve yet (the CLI exits on it).
    expect(closed).toBe(false);
    s.finish();
    await closing;
    expect(s.events.slice(0, 3)).toEqual([
      'open start opening',
      'open done opening',
      'close opening',
    ]);
    await refused;
    // The session never opened, so no tenant was created for it.
    expect(s.events.filter((e) => e.startsWith('open start'))).toEqual(['open start opening']);
  });

  it('WP-314k AC4 an open after close is refused before any stack opens', async () => {
    const s = slowStacks();
    const target = createLocalTarget(options(s.openStack));
    await target.close();
    await expect(target.open(setup({ name: 'late' }))).rejects.toThrow(
      'the run was interrupted before the scenario started',
    );
    await expect(target.open(setup({ name: 'late' }))).rejects.toBeInstanceOf(SetupError);
    expect(s.events).toEqual([]);
  });
});

describe('target from the environment (format "Running")', () => {
  it('AC7 --target aws and an incomplete local environment are usage errors', async () => {
    await expect(localTargetFromEnv('aws', {})).rejects.toBeInstanceOf(UsageError);
    await expect(localTargetFromEnv('local', {})).rejects.toThrow(
      'Invalid environment for --target local',
    );
    await expect(
      localTargetFromEnv('local', {
        SPUR_DATABASE_URL: 'postgres://u:p@localhost:1/db',
        SPUR_RUNTIME: 'memory',
      }),
    ).rejects.toThrow('the local target needs the compose stack (pnpm stack:up) and migrations');
    const target = await localTargetFromEnv('local', {
      SPUR_DATABASE_URL: 'postgres://u:p@localhost:1/db',
      SPUR_RUNTIME: 'local',
      SPUR_AS2_STUB_DIR: await tempRoot(),
    });
    await target.close();
  });

  it('WP-314k AC7 Q-420 an SQS endpoint that is not the local ElasticMQ is a usage error before any call', async () => {
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      calls.push(String(input));
      throw new Error('no network in this test');
    };
    try {
      for (const endpoint of [
        'https://sqs.us-east-1.amazonaws.com',
        'https://SQS.eu-west-1.AmazonAWS.com.',
        'http://amazonaws.com:9324',
        'https://queue.example.org',
        'http://10.0.0.5:9324',
        'http://user:secret@127.0.0.1:9324',
        'ftp://127.0.0.1:9324',
      ]) {
        const result = localTargetFromEnv('local', {
          SPUR_DATABASE_URL: 'postgres://u:p@localhost:1/db',
          SPUR_RUNTIME: 'local',
          SPUR_SQS_ENDPOINT: endpoint,
        });
        await expect(result, endpoint).rejects.toBeInstanceOf(UsageError);
        await expect(result, endpoint).rejects.toThrow('SPUR_SQS_ENDPOINT');
        await expect(result, endpoint).rejects.toThrow('never AWS');
      }
      expect(calls).toEqual([]);
      const stub = await tempRoot();
      for (const endpoint of [
        'http://127.0.0.1:9324',
        'http://localhost:9324',
        'http://[::1]:9324',
        'http://elasticmq:9324',
        'http://sqs.localhost:9324',
      ]) {
        const target = await localTargetFromEnv('local', {
          SPUR_DATABASE_URL: 'postgres://u:p@localhost:1/db',
          SPUR_RUNTIME: 'local',
          SPUR_SQS_ENDPOINT: endpoint,
          SPUR_AS2_STUB_DIR: stub,
        });
        await target.close();
      }
      expect(calls).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('WP-314c SPUR_AS2_STUB_DIR is validated at start and names the variable, never the path', async () => {
    const base = { SPUR_DATABASE_URL: 'postgres://u:p@localhost:1/db', SPUR_RUNTIME: 'local' };
    const missing = join(await tempRoot(), 'no-such-stub');
    const error = await localTargetFromEnv('local', { ...base, SPUR_AS2_STUB_DIR: missing }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(UsageError);
    expect((error as Error).message).toContain('SPUR_AS2_STUB_DIR');
    expect((error as Error).message).not.toContain(missing);
    await expect(localTargetFromEnv('local', { ...base, SPUR_AS2_STUB_DIR: '' })).rejects.toThrow(
      'SPUR_AS2_STUB_DIR',
    );
    await expect(
      localTargetFromEnv('local', {
        ...base,
        SPUR_AS2_STUB_DIR: await tempRoot(),
        SPUR_S3_ENDPOINT: 'not a url',
      }),
    ).rejects.toThrow('SPUR_S3_ENDPOINT');
  });
});

describe('runner sources (AGENTS.md)', () => {
  it('WP-314c AC5 no module of the runner imports an AWS SDK package directly', async () => {
    const src = new URL('../src/', import.meta.url);
    const files = (await readdir(src, { recursive: true })).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const text = await readFile(new URL(file, src), 'utf8');
      // import … from, export … from, a side-effect import, import() and require().
      expect(text, file).not.toMatch(/\bfrom\s*['"]@aws-sdk\//);
      expect(text, file).not.toMatch(/\bimport\s*['"]@aws-sdk\//);
      expect(text, file).not.toMatch(/\b(import|require)\s*\(\s*['"`]@aws-sdk\//);
    }
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    expect(deps.filter((d) => d.startsWith('@aws-sdk/'))).toEqual([]);
  });
});

const TWIN_HOST = 'sftp.twin.example';
const TWIN_SECRET = 'twin-pass';

/** A fake API whose bundle has `in` and `out` on one remote twin, and the drivers for it. */
async function remoteApi(remote: MemoryRemote, type: 'sftp' | 'ftp' = 'sftp') {
  const connection =
    type === 'sftp'
      ? { host: TWIN_HOST, port: 2222, username: 'spur', hostKeys: [remote.fingerprint] }
      : { host: TWIN_HOST, port: 2121, username: 'spur' };
  const api = await fakeApi({
    HoldoutChannels: () => ({
      channels: [
        {
          id: 'c1',
          code: 'in',
          direction: 'IN',
          type,
          settings: { ...connection, inboundPath: '/upload/in' },
        },
        {
          id: 'c2',
          code: 'out',
          direction: 'OUT',
          type,
          settings: { ...connection, outboundPath: '/upload/out' },
        },
        // Not named and no secret: not read (the stack could not deliver to it either).
        {
          id: 'c3',
          code: 'quiet-out',
          direction: 'OUT',
          type,
          settings: { ...connection, outboundPath: '/upload/quiet' },
        },
        // Not named and not readable: no twin.
        { id: 'c4', code: 'broken-out', direction: 'OUT', type: 'localdir', settings: {} },
      ],
    }),
  });
  api.options.twins = {
    sftp: () => createSftpDriver(memorySftp(remote)),
    ftp: () => createFtpDriver(memoryFtp(remote).factory),
  };
  return api;
}

const twinSetup = (over = {}) =>
  setup({ secrets: { in: { password: TWIN_SECRET }, out: { password: TWIN_SECRET } }, ...over });

/** A report line or error must hold none of these (section 17 reporting rule, AC7). */
function expectNoLeak(text: string): void {
  for (const leak of [TWIN_HOST, TWIN_SECRET, '/upload', SECRET_PAYLOAD]) {
    expect(text).not.toContain(leak);
  }
}

describe('remote twins on the local target (WP-314b)', () => {
  for (const type of ['sftp', 'ftp'] as const) {
    it(`REQ-CH-002 AC1 AC2 a ${type} scenario drops on the inbound path and reads the outbound path; the twins are emptied at the end`, async () => {
      const remote = new MemoryRemote();
      const api = await remoteApi(remote, type);
      const target = createLocalTarget(api.options);
      const session = await target.open(twinSetup());
      expect(session.outboundChannels).toEqual(['out']);
      expect(remote.dirs.has('/upload/in') && remote.dirs.has('/upload/out')).toBe(true);
      expect(remote.dirs.has('/upload/quiet')).toBe(false);
      expect(remote.logins.every((l) => l.user === 'spur' && l.secret === TWIN_SECRET)).toBe(true);

      await session.drop('in', 'orders.edi', Buffer.from('payload'));
      expect(String(remote.files.get('/upload/in/orders.edi'))).toBe('payload');
      remote.write('/upload/out/order-1.json', OUTPUT);
      expect((await session.outbound('out')).map((f) => [f.name, String(f.bytes)])).toEqual([
        ['order-1.json', OUTPUT],
      ]);
      await session.close();
      expect([...remote.files.keys()]).toEqual([]);
      expect(api.workers).toEqual(['start tenant-1', 'stop tenant-1']);
      await target.close();
    });
  }

  it('AC6 AC7 a host key that does not match, a wrong secret or a missing secret fail the setup before the worker starts', async () => {
    const remote = new MemoryRemote();
    const cases: [object, string][] = [
      [
        { secrets: { in: { password: 'wrong' }, out: { password: TWIN_SECRET } } },
        'channel in: twin refused the login',
      ],
      [
        { secrets: { out: { password: TWIN_SECRET } } },
        'channel in: the manifest has no secret for the twin',
      ],
    ];
    for (const [over, message] of cases) {
      const api = await remoteApi(remote);
      const error = await createLocalTarget(api.options)
        .open(twinSetup(over))
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SetupError);
      expect((error as Error).message).toBe(message);
      expectNoLeak((error as Error).message);
      expect(api.workers).toEqual([]);
    }
    const stranger = new MemoryRemote('another-host-key');
    const api = await remoteApi(stranger);
    // The twin answers with a key the channel does not pin.
    api.options.twins = { sftp: () => createSftpDriver(memorySftp(remote)) };
    remote.logins.length = 0;
    await expect(createLocalTarget(api.options).open(twinSetup())).rejects.toThrow(
      'channel in: twin host key does not match',
    );
    expect(remote.logins).toEqual([]);
  });

  it('AC4 a twin location that holds a file fails the setup and is left alone; the twins are free again after', async () => {
    const remote = new MemoryRemote();
    remote.write('/upload/out/left-over.json', '{}');
    const api = await remoteApi(remote);
    const target = createLocalTarget(api.options);
    await expect(target.open(twinSetup())).rejects.toThrow(
      'channel out: the twin location is not empty',
    );
    expect([...remote.files.keys()]).toEqual(['/upload/out/left-over.json']);
    expect(api.workers).toEqual([]);
    remote.files.clear();
    await (await target.open(twinSetup())).close();
  });

  it('AC3 AC4 AC7 a file delivered twice and one no expectation covers fail the scenario; a temporary name is never read; the twins are emptied after the failure', async () => {
    const remote = new MemoryRemote();
    const api = await remoteApi(remote);
    // The stack's answer to the drop: the expected file twice, a stray one and an upload in progress.
    remote.onLanded = (path) => {
      if (!path.startsWith('/upload/in/')) return;
      remote.write('/upload/out/order-1.json', OUTPUT);
      remote.write('/upload/out/order-2.json', OUTPUT);
      remote.write('/upload/out/stray.txt', SECRET_PAYLOAD);
      remote.write('/upload/out/.order-3.json.spur-tmp', 'partial');
    };
    const root = await tempRoot();
    await writeScenario(root, 'twice', {
      secrets: { in: { password: TWIN_SECRET }, out: { password: TWIN_SECRET } },
      expect: {
        outbound: [
          { channel: 'out', name: '*.json', file: 'expected/order.json', compare: 'byte' },
        ],
      },
    });
    const [scenario] = await loadScenarios(root);
    const result = await runScenario(createLocalTarget(api.options), scenario as never, {
      pollMs: 10,
    });
    expect(result.passed).toBe(false);
    expect(result.symptoms).toEqual([
      'expected outbound file 1 on channel out delivered more than once',
      '1 unexpected outbound file on channel out',
    ]);
    for (const symptom of result.symptoms) expectNoLeak(symptom);
    expect(remote.reads.some((r) => r.includes('spur-tmp'))).toBe(false);
    // Emptied although the scenario failed; the upload in progress is not the runner's.
    expect([...remote.files.keys()]).toEqual(['/upload/out/.order-3.json.spur-tmp']);
  });

  it('AC5 two parallel scenarios on the same remote path never overlap: the second waits before its worker starts and its budget begins', async () => {
    const remote = new MemoryRemote();
    const api = await remoteApi(remote);
    const order: string[] = [];
    remote.onLanded = (path) => {
      if (!path.startsWith('/upload/in/')) return;
      order.push(`landed ${path.slice(path.lastIndexOf('/') + 1)}`);
      // Each scenario's output appears a little after its drop.
      setTimeout(
        () => remote.write(`/upload/out/${path.slice(path.lastIndexOf('/') + 1)}.json`, OUTPUT),
        30,
      );
    };
    const startWorker = api.options.startWorker as NonNullable<LocalTargetOptions['startWorker']>;
    let tenants = 0;
    api.options.createTenant = async () => ({ tenantId: `tenant-${++tenants}`, key: 'spur_key' });
    api.options.startWorker = async (tenantId) => {
      order.push(`start ${tenantId}`);
      const worker = await startWorker(tenantId);
      return {
        ...worker,
        stop: async () => {
          order.push(`stop ${tenantId}`);
          await worker.stop();
        },
      };
    };
    const root = await tempRoot();
    for (const name of ['first', 'second']) {
      await writeScenario(root, name, {
        secrets: { in: { password: TWIN_SECRET }, out: { password: TWIN_SECRET } },
        inbound: [{ channel: 'in', file: 'inbound/orders.edi', name: `${name}.edi` }],
        expect: {
          outbound: [
            { channel: 'out', name: '*.json', file: 'expected/order.json', compare: 'byte' },
          ],
        },
        timeBudgetSeconds: 1,
      });
    }
    const results = await runScenarios(
      createLocalTarget(api.options),
      await loadScenarios(root),
      2,
      {
        pollMs: 10,
      },
    );
    expect(results.map((r) => [r.name, r.passed, r.symptoms])).toEqual([
      ['first', true, []],
      ['second', true, []],
    ]);
    // Whichever claims the twins first runs alone; the other's worker starts after it ended.
    expect(order.map((e) => e.split(' ')[0])).toEqual([
      'start',
      'landed',
      'stop',
      'start',
      'landed',
      'stop',
    ]);
    expect(order[0]).toBe(order[2]?.replace('stop', 'start'));
    expect(order[3]).toBe(order[5]?.replace('stop', 'start'));
    expect(new Set([order[0], order[3]])).toEqual(new Set(['start tenant-1', 'start tenant-2']));
  });
});

const CONNECTOR = 'c-0123456789abcdef0';
const AS2_PROFILES = {
  localProfileId: 'p-0123456789abcdef0',
  partnerProfileId: 'p-0123456789abcdef1',
};

/**
 * A fake API whose bundle has an `as2` inbound and outbound channel on the folder stub at
 * `stubRoot`; `react` is the stack's answer to a drop (what the worker would send).
 */
async function as2Api(
  stubRoot: string,
  react: (drop: { channel: TwinChannel; name: string }) => Promise<void>,
) {
  let listed = 0;
  const api = await fakeApi({
    HoldoutChannels: () => ({
      channels: [
        {
          // One channel id per applied bundle, as each scenario tenant's import makes its own.
          id: `in-${++listed}`,
          code: 'in',
          direction: 'IN',
          type: 'as2',
          settings: {
            agreementId: 'a-0123456789abcdef0',
            serverId: 's-0123456789abcdef0',
            ...AS2_PROFILES,
          },
        },
        {
          id: 'c-out',
          code: 'out',
          direction: 'OUT',
          type: 'as2',
          settings: { connectorId: CONNECTOR, ...AS2_PROFILES },
        },
      ],
    }),
  });
  let tenants = 0;
  api.options.createTenant = async () => ({ tenantId: `tenant-${++tenants}`, key: 'k' });
  api.options.twins = {
    as2: (): TwinDriver => {
      const driver = createAs2Driver({ stubRoot });
      return {
        ...driver,
        async drop(channel, secrets, name, bytes) {
          await driver.drop(channel, secrets, name, bytes);
          await react({ channel, name });
        },
      };
    },
  };
  return api;
}

describe('as2 twin on the local target (WP-314c)', () => {
  it('REQ-CH-010 REQ-ACK-005 AC2 an X12 file dropped on an as2 inbound channel is expected on the as2 outbound channel, and the outbound file artifact is sent', async () => {
    const stubRoot = await tempRoot();
    let transfers = 0;
    const api = await as2Api(stubRoot, async () => {
      await stubSend(stubRoot, CONNECTOR, `T${++transfers}`, 'order.json', OUTPUT);
    });
    const startWorker = api.options.startWorker as NonNullable<LocalTargetOptions['startWorker']>;
    api.options.startWorker = async (tenantId) => ({
      ...(await startWorker(tenantId)),
      artifacts: async () => [
        artifact({ id: 'f1', channelId: 'in-1', filename: 'po.x12' }),
        artifact({
          id: 'f2',
          direction: 'out',
          stage: 'sent',
          channelId: 'c-out',
          ackState: 'accepted',
        }),
      ],
    });
    const root = await tempRoot();
    await writeScenario(
      root,
      'bigbox',
      {
        secrets: undefined,
        inbound: [{ channel: 'in', file: 'inbound/po.x12' }],
        expect: {
          outbound: [
            { channel: 'out', name: '*.json', file: 'expected/order.json', compare: 'byte' },
          ],
          artifacts: [
            { match: { kind: 'file', direction: 'in', channel: 'in' }, status: 'ok' },
            {
              match: { kind: 'file', direction: 'out', channel: 'out' },
              count: 1,
              status: 'ok',
              stage: 'sent',
            },
          ],
        },
      },
      { 'inbound/po.x12': 'ISA*00*SYNTHETIC~' },
    );
    const [scenario] = await loadScenarios(root);
    const result = await runScenario(createLocalTarget(api.options), scenario as never, {
      pollMs: 10,
    });
    expect(result.symptoms).toEqual([]);
    expect(result.passed).toBe(true);
    // The inbox and the scenario's transfer are removed at the end.
    expect(await readdir(join(stubRoot, 'inbox'))).toEqual([]);
    expect(await readdir(join(stubRoot, 'outbox', CONNECTOR))).toEqual([]);
  });

  it('AC3 manifest.json is never an outbound file, and a file sent twice through the stub fails No unexpected files', async () => {
    const stubRoot = await tempRoot();
    const api = await as2Api(stubRoot, async () => {
      await stubSend(stubRoot, CONNECTOR, 'T1', 'order.json', OUTPUT);
      await stubSend(stubRoot, CONNECTOR, 'T2', 'order.json', OUTPUT);
    });
    const root = await tempRoot();
    await writeScenario(root, 'twice', {
      secrets: undefined,
      expect: {
        outbound: [{ channel: 'out', name: '*', file: 'expected/order.json', compare: 'byte' }],
      },
    });
    const [scenario] = await loadScenarios(root);
    const result = await runScenario(createLocalTarget(api.options), scenario as never, {
      pollMs: 10,
    });
    expect(result.passed).toBe(false);
    // Only the second copy is unexpected: the manifests of both sends are not files.
    expect(result.symptoms).toEqual([
      'expected outbound file 1 on channel out delivered more than once',
    ]);
  });

  it("AC4 two parallel scenarios on the same connector id never overlap, and each drops into its own tenant's stub inbox", async () => {
    const stubRoot = await tempRoot();
    const order: string[] = [];
    const inboxes: string[] = [];
    const api = await as2Api(stubRoot, async ({ channel, name }) => {
      order.push(`landed ${name}`);
      inboxes.push(channel.id);
      // Only this scenario's file is in the inbox of its channel.
      expect(await readdir(join(stubRoot, 'inbox', channel.id))).toEqual([name]);
      setTimeout(() => void stubSend(stubRoot, CONNECTOR, `T-${name}`, `${name}.json`, OUTPUT), 30);
    });
    const startWorker = api.options.startWorker as NonNullable<LocalTargetOptions['startWorker']>;
    api.options.startWorker = async (tenantId) => {
      order.push(`start ${tenantId}`);
      const worker = await startWorker(tenantId);
      return {
        ...worker,
        stop: async () => {
          order.push(`stop ${tenantId}`);
          await worker.stop();
        },
      };
    };
    const root = await tempRoot();
    for (const name of ['first', 'second']) {
      await writeScenario(root, name, {
        secrets: undefined,
        inbound: [{ channel: 'in', file: 'inbound/orders.edi', name: `${name}.x12` }],
        expect: {
          outbound: [
            { channel: 'out', name: '*.json', file: 'expected/order.json', compare: 'byte' },
          ],
        },
        timeBudgetSeconds: 1,
      });
    }
    const results = await runScenarios(
      createLocalTarget(api.options),
      await loadScenarios(root),
      2,
      {
        pollMs: 10,
      },
    );
    expect(results.map((r) => [r.name, r.passed, r.symptoms])).toEqual([
      ['first', true, []],
      ['second', true, []],
    ]);
    expect(order.map((e) => e.split(' ')[0])).toEqual([
      'start',
      'landed',
      'stop',
      'start',
      'landed',
      'stop',
    ]);
    expect(new Set(inboxes).size).toBe(2);
  });
});
