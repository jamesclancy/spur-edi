import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Artifact } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { localTargetFromEnv } from '../src/local/env.ts';
import { createLocalTarget, type LocalTargetOptions } from '../src/local/target.ts';
import { UsageError } from '../src/manifest.ts';
import { SetupError } from '../src/target.ts';
import { tempRoot } from './helpers.ts';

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
        { channels: ['in', 'sftp-out'] },
        'channel sftp-out: the local target has no twin for type sftp yet',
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
      'twin folder of channel out is not empty',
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
    const startWorker = api.options.startWorker;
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
    ).rejects.toThrow('SPUR_RUNTIME');
    const target = await localTargetFromEnv('local', {
      SPUR_DATABASE_URL: 'postgres://u:p@localhost:1/db',
      SPUR_RUNTIME: 'local',
    });
    await target.close();
  });
});
