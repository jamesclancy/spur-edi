import { randomUUID } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createMemoryTrackingStore, SystemClock, TestClock } from '@spur/adapters-local';
import { createChannelStateStore } from '@spur/channels';
import { MemoryS3Server } from '@spur/channels/testing';
import type { CompiledConfig } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { folderArchiveStore, s3ArchiveStore } from '../src/local/archives.ts';
import {
  type ArchiveStore,
  createLocalTarget,
  type LocalTargetOptions,
  monthsBetween,
  type TenantWorker,
} from '../src/local/target.ts';
import type { TwinChannel } from '../src/local/twins/driver.ts';
import { createFtpDriver } from '../src/local/twins/ftp.ts';
import { createLocaldirDriver } from '../src/local/twins/localdir.ts';
import { createS3Driver } from '../src/local/twins/s3.ts';
import { createSftpDriver } from '../src/local/twins/sftp.ts';
import {
  artifactEvents,
  eventView,
  tenantArtifactsWithEvents,
  tenantChannelHealth,
  tenantRuns,
} from '../src/local/worker.ts';
import { tempRoot } from './helpers.ts';
import { ftpReply, MemoryRemote, memoryFtp, memorySftp } from './twin-stubs.ts';

// WP-314h on the local target: the worker's reads (events, runs, channel health), the archive
// stores, the twins' folder listings, and the session that joins them.

const TWIN_SECRET = 'twin-pass';
const ARTIFACT_ID = '0b9e6a52-6f0c-4b7e-9d51-6a1c3a4b5c6d';

describe('worker reads (WP-314h)', () => {
  it('REQ-ACK-005 AC1 AC6 events are read through listEvents, every page, without their message, data values as strings', async () => {
    const clock = new SystemClock();
    const tracking = createMemoryTrackingStore({ clock });
    const tenant = randomUUID();
    const id = randomUUID();
    const at = clock.now().toISOString();
    await tracking.appendEvents(
      tenant,
      id,
      Array.from({ length: 101 }, (_, i) => ({
        at,
        level: 'info' as const,
        message: 'The file was sent to SECRET',
        code: i === 0 ? 'SENT' : 'NOTE',
        data: { remoteName: 'a.edi', n: i, ok: true, nested: { x: 1 } },
      })),
    );
    const events = await artifactEvents(tracking, tenant, id);
    expect(events).toHaveLength(101);
    expect(events[0]).toEqual({
      level: 'info',
      code: 'SENT',
      data: { remoteName: 'a.edi', n: '0', ok: 'true', nested: '{"x":1}' },
    });
    expect(JSON.stringify(events)).not.toContain('SECRET');
    expect(eventView({ artifactId: id, at, seq: 1, level: 'warn', message: 'm' })).toEqual({
      level: 'warn',
      data: {},
    });
  });

  it('REQ-ACK-005 AC1 artifacts carry their events only when asked for', async () => {
    const clock = new SystemClock();
    const tracking = createMemoryTrackingStore({ clock });
    const tenant = randomUUID();
    const runId = randomUUID();
    await tracking.createRun(tenant, {
      id: runId,
      trigger: 'event',
      open: true,
      startedAt: clock.now().toISOString(),
    });
    const id = randomUUID();
    await tracking.createArtifact(tenant, {
      id,
      kind: 'file',
      direction: 'out',
      stage: 'received',
      runId,
    });
    await tracking.appendEvents(tenant, id, [
      { at: clock.now().toISOString(), level: 'info', code: 'SENT', message: 'm' },
    ]);
    const search = {
      query: async () => ({ items: [{ id }], hasNextPage: false }),
    } as unknown as Parameters<typeof tenantArtifactsWithEvents>[0]['search'];
    const plain = await tenantArtifactsWithEvents({ search, tracking, clock }, tenant, false);
    expect(plain[0]?.events).toBeUndefined();
    const withEvents = await tenantArtifactsWithEvents({ search, tracking, clock }, tenant, true);
    expect(withEvents[0]?.events).toEqual([{ level: 'info', code: 'SENT', data: {} }]);
  });

  it('REQ-CH-011 AC4 runs come with their route code and channel health from the channel state store', async () => {
    const clock = new SystemClock();
    const tracking = createMemoryTrackingStore({ clock });
    const tenant = randomUUID();
    const routeId = randomUUID();
    const startedAt = clock.now().toISOString();
    for (let i = 0; i < 101; i++) {
      await tracking.createRun(tenant, {
        id: randomUUID(),
        trigger: i === 0 ? 'manual' : 'event',
        startedAt,
        ...(i === 0 ? { routeId } : i === 1 ? { routeId: randomUUID() } : {}),
      });
    }
    const configSnapshots = {
      current: async () =>
        ({ routes: [{ id: routeId, code: 'DEMO' }] }) as unknown as CompiledConfig,
    };
    const runs = await tenantRuns({ tracking, configSnapshots }, tenant);
    expect(runs).toHaveLength(101);
    expect(runs.filter((r) => r.route === 'DEMO')).toEqual([
      { trigger: 'manual', status: 'running', route: 'DEMO' },
    ]);
    // A route that is not in the configuration any more has no code.
    expect(runs.filter((r) => r.route === undefined)).toHaveLength(100);

    const channel = randomUUID();
    const state = createChannelStateStore(tracking, clock, tenant);
    await state.recordPollFailure(channel, 'CHANNEL_AUTH');
    await state.recordPollFailure(channel, 'CHANNEL_AUTH');
    const health = await tenantChannelHealth({ tracking, clock }, tenant, [channel, 'other']);
    expect(health[channel]).toMatchObject({
      consecutiveFailures: 2,
      lastSuccessAt: null,
      lastErrorCode: 'CHANNEL_AUTH',
    });
    expect(health.other).toMatchObject({ consecutiveFailures: 0, lastErrorCode: null });
  });
});

describe('archive stores (WP-314h)', () => {
  it('REQ-CH-012 AC2 the months of a scenario, in UTC, across a year', () => {
    expect(
      monthsBetween(new Date('2026-11-30T23:00:00Z'), new Date('2027-01-01T00:00:00Z')),
    ).toEqual(['2026/11/', '2026/12/', '2027/01/']);
    expect(
      monthsBetween(new Date('2026-12-24T00:00:00Z'), new Date('2026-12-25T00:00:00Z')),
    ).toEqual(['2026/12/']);
  });

  it('REQ-CH-012 AC2 the blob folder store lists the objects directly under a prefix and reads them', async () => {
    const root = await tempRoot();
    const prefix = 't/t1/archive/c1/2026/12/';
    await mkdir(join(root, 'objects', ...prefix.split('/'), 'deeper'), { recursive: true });
    await writeFile(join(root, 'objects', ...prefix.split('/'), 'orders.edi'), 'bytes');
    const store = folderArchiveStore(root);
    expect(await store.list(prefix)).toEqual([`${prefix}orders.edi`]);
    expect(String(await store.read(`${prefix}orders.edi`))).toBe('bytes');
    expect(await store.list('t/t1/archive/none/2026/12/')).toEqual([]);
    await writeFile(join(root, 'objects', 't', 'file-not-folder'), 'x');
    await expect(store.list('t/file-not-folder/')).rejects.toThrow();
  });

  it('REQ-CH-012 AC2 the S3 store lists the bucket under a prefix with the stack credentials', async () => {
    const server = new MemoryS3Server({
      clock: new TestClock(new Date('2026-12-24T00:00:00Z')),
      accessKeyId: 'k',
      secretAccessKey: 's',
    });
    server.createBucket('payloads');
    const config = {
      region: 'us-east-1',
      endpoint: 'http://s3.example',
      forcePathStyle: true,
      credentials: { accessKeyId: 'k', secretAccessKey: 's' },
    };
    const client = server.factory(config);
    const prefix = 't/t1/archive/c1/2026/12/';
    for (const name of ['orders.edi', `orders.edi.${ARTIFACT_ID}`]) {
      await client.put(
        'payloads',
        `${prefix}${name}`,
        Readable.from([Buffer.from(name)]),
        name.length,
      );
    }
    const store = s3ArchiveStore(server.factory, config, 'payloads');
    expect(await store.list(prefix)).toEqual([
      `${prefix}orders.edi`,
      `${prefix}orders.edi.${ARTIFACT_ID}`,
    ]);
    expect(String(await store.read(`${prefix}orders.edi`))).toBe('orders.edi');
  });
});

const sftpIn = (settings: Record<string, unknown> = {}): TwinChannel => ({
  id: 'c1',
  code: 'in',
  direction: 'in',
  type: 'sftp',
  settings: {
    host: 'twin.example',
    username: 'spur',
    hostKeys: [new MemoryRemote().fingerprint],
    inboundPath: '/upload/in',
    ...settings,
  },
});

describe('twin folder listings (WP-314h expect.remote)', () => {
  it('REQ-CH-002 AC3 localdir lists its folder, a moveTo folder resolved against it, and a missing folder as empty', async () => {
    const root = await tempRoot();
    const channel: TwinChannel = {
      id: 'c',
      code: 'in',
      direction: 'in',
      type: 'localdir',
      settings: { folder: join(root, 'in') },
    };
    await mkdir(join(root, 'in', 'done'), { recursive: true });
    await writeFile(join(root, 'in', 'left.edi'), 'x');
    await writeFile(join(root, 'in', '.up.edi.spur-tmp'), 'x');
    await writeFile(join(root, 'in', 'done', 'moved.edi'), 'x');
    const driver = createLocaldirDriver();
    expect(await driver.listFolder?.(channel, {})).toEqual(['left.edi']);
    expect(await driver.listFolder?.(channel, {}, 'done')).toEqual(['moved.edi']);
    expect(await driver.listFolder?.(channel, {}, join(root, 'in', 'done'))).toEqual(['moved.edi']);
    expect(await driver.listFolder?.(channel, {}, 'missing')).toEqual([]);
    await writeFile(join(root, 'a-file'), 'x');
    await expect(driver.listFolder?.(channel, {}, join(root, 'a-file'))).rejects.toThrow();
  });

  it('REQ-CH-002 AC3 sftp and ftp list the inbound path or a given folder; sftp reads a missing folder as empty', async () => {
    const remote = new MemoryRemote();
    remote.write('/upload/in/left.edi', 'x');
    remote.write('/upload/done/moved.edi', 'x');
    const secrets = { password: TWIN_SECRET };
    const sftp = createSftpDriver(memorySftp(remote));
    expect(await sftp.listFolder?.(sftpIn(), secrets)).toEqual(['left.edi']);
    expect(await sftp.listFolder?.(sftpIn(), secrets, '/upload/done')).toEqual(['moved.edi']);
    expect(await sftp.listFolder?.(sftpIn(), secrets, '/upload/none')).toEqual([]);
    await sftp.close();
    const ftp = createFtpDriver(memoryFtp(remote).factory);
    const ftpIn = { ...sftpIn(), type: 'ftp' };
    expect(await ftp.listFolder?.(ftpIn, secrets)).toEqual(['left.edi']);
    expect(await ftp.listFolder?.(ftpIn, secrets, '/upload/done')).toEqual(['moved.edi']);
    remote.failures.set('list', ftpReply(550));
    expect(await ftp.listFolder?.(ftpIn, secrets, '/upload/none')).toEqual([]);
    remote.failures.set('list', ftpReply(421));
    await expect(ftp.listFolder?.(ftpIn, secrets, '/upload/none')).rejects.toThrow(
      'channel in: the ftp twin failed to list a folder',
    );
    remote.failures.delete('list');
    await ftp.close();
  });

  it('REQ-CH-002 AC3 s3 lists the inbound prefix or a given prefix', async () => {
    const server = new MemoryS3Server({
      clock: new TestClock(new Date('2026-12-24T00:00:00Z')),
      accessKeyId: 'k',
      secretAccessKey: 's',
    });
    server.createBucket('partner');
    const driver = createS3Driver({
      clientFactory: server.factory,
      stack: { credentials: { accessKeyId: 'k', secretAccessKey: 's' } },
    });
    const channel: TwinChannel = {
      id: 'c',
      code: 'in',
      direction: 'in',
      type: 's3',
      settings: { bucket: 'partner', endpoint: 'http://s3.example', prefix: 'in/' },
    };
    await driver.drop(channel, {}, 'left.edi', Buffer.from('x'));
    await driver.drop(
      { ...channel, settings: { ...channel.settings, prefix: 'done' } },
      {},
      'moved.edi',
      Buffer.from('x'),
    );
    expect(await driver.listFolder?.(channel, {})).toEqual(['left.edi']);
    expect(await driver.listFolder?.(channel, {}, 'done')).toEqual(['moved.edi']);
  });
});

/** A fake API with one sftp inbound channel and one localdir outbound channel. */
async function fakeApi(remote: MemoryRemote, worker: Partial<WorkerLike> = {}) {
  const root = await tempRoot();
  const answers: Record<string, () => unknown> = {
    HoldoutUpload: () => ({
      createUpload: { uploadKey: 'uploads/k', url: 'http://blobs/put', headers: {} },
    }),
    HoldoutPreview: () => ({ previewConfigImport: { diffHash: 'h1' } }),
    HoldoutApply: () => ({ applyConfigImport: { run: { id: 'r1', status: 'OK' }, errors: [] } }),
    HoldoutChannels: () => ({
      channels: [
        { ...sftpIn(), direction: 'IN' },
        {
          id: 'c2',
          code: 'out',
          direction: 'OUT',
          type: 'localdir',
          settings: { folder: join(root, 'out') },
        },
      ],
    }),
    HoldoutSecret: () => ({ setChannelSecret: { errors: [] } }),
  };
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === 'http://blobs/put') return new Response(null, { status: 200 });
    const body = JSON.parse(String(init?.body)) as { query: string };
    const op = /(?:query|mutation)\s+(\w+)/.exec(body.query)?.[1] ?? '';
    return Response.json({ data: answers[op]?.() });
  };
  const options: LocalTargetOptions = {
    apiUrl: 'http://api/graphql',
    fetch: fetchFn,
    createTenant: async () => ({ tenantId: 'tenant-1', key: 'spur_key' }),
    startWorker: async () => ({ stop: async () => {}, artifacts: async () => [], ...worker }),
    twins: { sftp: () => createSftpDriver(memorySftp(remote)), localdir: createLocaldirDriver },
  };
  return { root, options };
}

type WorkerLike = Omit<TenantWorker, 'stop'>;

describe('observations on the local target session (WP-314h)', () => {
  it('REQ-CH-011 SPEC-Q-546 an outbound channel named only for its health is prepared and cleaned as before, so a route delivering to it leaves nothing for the next scenario', async () => {
    const remote = new MemoryRemote();
    const api = await fakeApi(remote);
    const target = createLocalTarget(api.options);
    const session = await target.open({
      name: 'health-out',
      bundle: Buffer.from('zip'),
      secrets: { in: { password: TWIN_SECRET } },
      channels: ['in', 'out'],
      observeOnly: ['out'],
    });
    await writeFile(join(api.root, 'out', 'delivered.json'), '{}');
    expect((await session.outbound('out')).map((f) => f.name)).toEqual(['delivered.json']);
    await session.close();
    expect(await readdir(join(api.root, 'out'))).toEqual([]);
    await target.close();
  });

  it('REQ-CH-005 REQ-CH-011 AC4 a channel only observed is held but never logged in to, so a wrong secret starts; its health and runs are read through the worker', async () => {
    const remote = new MemoryRemote();
    const asked: string[] = [];
    const api = await fakeApi(remote, {
      runs: async () => [{ trigger: 'manual', status: 'error', route: 'DEMO' }],
      channelHealth: async (ids) => {
        asked.push(...ids);
        return {
          c1: {
            consecutiveFailures: 3,
            lastSuccessAt: null,
            lastFailureAt: '2026-12-24T00:00:00.000Z',
            lastErrorCode: 'CHANNEL_AUTH',
          },
        };
      },
    });
    const target = createLocalTarget(api.options as LocalTargetOptions);
    const session = await target.open({
      name: 'auth',
      bundle: Buffer.from('zip'),
      secrets: { in: { password: 'wrong' } },
      channels: ['in'],
      observeOnly: ['in'],
    });
    expect(remote.logins).toEqual([]);
    expect(await session.channelHealth?.('in')).toEqual({
      consecutiveFailures: 3,
      lastSuccess: false,
      lastErrorCode: 'CHANNEL_AUTH',
    });
    expect(asked).toEqual(['c1']);
    expect(await session.runs?.()).toEqual([{ trigger: 'manual', status: 'error', route: 'DEMO' }]);
    await expect(session.channelHealth?.('nope')).rejects.toThrow('the bundle has no channel nope');
    await session.close();
    // Nothing was cleaned either: the runner never logged in.
    expect(remote.logins).toEqual([]);
    await target.close();
  });

  it('REQ-CH-002 AC3 remote reads an inbound twin in its folder or a {scenario} folder; outbound channels and twins without folders are refused', async () => {
    const remote = new MemoryRemote();
    const api = await fakeApi(remote);
    const target = createLocalTarget(api.options);
    const session = await target.open({
      name: 'moved',
      bundle: Buffer.from('zip'),
      secrets: { in: { password: TWIN_SECRET } },
      channels: ['in'],
    });
    remote.write('/upload/in/left.edi', 'x');
    expect(await session.remote?.('in')).toEqual(['left.edi']);
    const folders = [...remote.ops].length;
    expect(await session.remote?.('in', '/upload/done-{scenario}')).toEqual([]);
    const listed = remote.ops.slice(folders).find((o) => o.startsWith('exists /upload/done-'));
    // The token is the session's: `moved-<random>`.
    expect(listed).toMatch(/^exists \/upload\/done-moved-[0-9a-f]{8}$/);
    await expect(session.remote?.('out')).rejects.toThrow(
      'channel out: expect.remote reads inbound channels only',
    );
    // Checked again once the token is in: a folder that is not the scenario's own is refused.
    for (const folder of ['../etc', '/etc', 'done']) {
      await expect(session.remote?.('in', folder)).rejects.toThrow(
        "channel in: the remote folder is not the scenario's own",
      );
    }
    await session.close();
    await target.close();
  });

  it('WP-541 REQ-CH-012 archives after clock steps list every month up to the moved clock', async () => {
    const remote = new MemoryRemote();
    const api = await fakeApi(remote);
    const listed: string[] = [];
    const archives: ArchiveStore = {
      async list(prefix) {
        listed.push(prefix);
        return [];
      },
      read: async () => Buffer.from(''),
    };
    const clock = new TestClock(new Date('2026-12-24T00:00:00Z'));
    const { apiUrl = '', startWorker } = api.options;
    if (startWorker === undefined) throw new Error('no worker');
    const advanced: number[] = [];
    const target = createLocalTarget({
      ...api.options,
      archives,
      clock,
      // A stack with clock control: the scenario's clock moves, the system clock does not.
      openStack: async () => ({
        apiUrl,
        apiBase: new URL(apiUrl).origin,
        startWorker,
        advanceClock: async (seconds) => {
          advanced.push(seconds);
        },
        close: async () => {},
      }),
    });
    const session = await target.open({
      name: 'archive',
      bundle: Buffer.from('zip'),
      secrets: { in: { password: TWIN_SECRET } },
      channels: ['in'],
    });
    await session.advanceClock?.(30 * 86_400);
    await session.advanceClock?.(30 * 86_400);
    expect(advanced).toEqual([30 * 86_400, 30 * 86_400]);
    await session.archives?.('in');
    expect(listed).toEqual([
      't/tenant-1/archive/c1/2026/12/',
      't/tenant-1/archive/c1/2027/01/',
      't/tenant-1/archive/c1/2027/02/',
    ]);
    await session.close();
    await target.close();
  });

  it('REQ-CH-012 AC2 archives lists the tenant prefix of the channel for each month of the scenario; failures name the channel only', async () => {
    const remote = new MemoryRemote();
    const api = await fakeApi(remote);
    const listed: string[] = [];
    let fail = false;
    const archives: ArchiveStore = {
      async list(prefix) {
        listed.push(prefix);
        if (fail) throw new Error(`listing ${prefix} failed`);
        return [`${prefix}orders.edi`, `${prefix}orders.edi.${ARTIFACT_ID}`];
      },
      async read(key) {
        if (fail) throw new Error(`reading ${key} failed`);
        return Buffer.from('bytes');
      },
    };
    const clock = new TestClock(new Date('2026-12-24T00:00:00Z'));
    const target = createLocalTarget({ ...api.options, archives, clock });
    const session = await target.open({
      name: 'archive',
      bundle: Buffer.from('zip'),
      secrets: { in: { password: TWIN_SECRET } },
      channels: ['in'],
    });
    const copies = (await session.archives?.('in')) ?? [];
    expect(listed).toEqual(['t/tenant-1/archive/c1/2026/12/']);
    expect(copies.map((c) => c.name)).toEqual(['orders.edi', `orders.edi.${ARTIFACT_ID}`]);
    expect(String(await copies[0]?.read())).toBe('bytes');
    fail = true;
    await expect(copies[0]?.read()).rejects.toThrow('channel in: reading an archive copy failed');
    await expect(session.archives?.('in')).rejects.toThrow(
      'channel in: listing the archive failed',
    );
    await expect(session.archives?.('nope')).rejects.toThrow('the bundle has no channel nope');
    await session.close();

    const without = createLocalTarget(api.options);
    const plain = await without.open({
      name: 'archive',
      bundle: Buffer.from('zip'),
      secrets: { in: { password: TWIN_SECRET } },
      channels: ['in'],
    });
    await expect(plain.archives?.('in')).rejects.toThrow('the target has no archive store');
    // A worker without the WP-314h reads cannot answer runs or health.
    await expect(plain.runs?.()).rejects.toThrow('the worker cannot read runs');
    await expect(plain.channelHealth?.('in')).rejects.toThrow(
      'the worker cannot read channel health',
    );
    await plain.close();
    await target.close();
    await without.close();
  });

  it('REQ-ACK-005 AC1 artifacts are read with events only when asked, and carry them', async () => {
    const remote = new MemoryRemote();
    const reads: (boolean | undefined)[] = [];
    const api = await fakeApi(remote, {
      artifacts: async (read) => {
        reads.push(read?.events);
        return [
          {
            tenantId: 'tenant-1',
            id: 'a1',
            kind: 'file',
            direction: 'out',
            stage: 'sent',
            status: 'ok',
            test: false,
            runId: 'r',
            parentIds: [],
            attempt: 1,
            ackState: 'none',
            version: 1,
            createdAt: '2026-12-24T00:00:00.000Z',
            updatedAt: '2026-12-24T00:00:00.000Z',
            ...(read?.events === true
              ? { events: [{ level: 'info', code: 'SENT', data: { remoteName: 'x' } }] }
              : {}),
          },
        ];
      },
    });
    const target = createLocalTarget(api.options);
    const session = await target.open({
      name: 'events',
      bundle: Buffer.from('zip'),
      secrets: { in: { password: TWIN_SECRET } },
      channels: ['in'],
    });
    expect((await session.artifacts())[0]?.events).toBeUndefined();
    expect((await session.artifacts({ events: true }))[0]?.events).toEqual([
      { level: 'info', code: 'SENT', data: { remoteName: 'x' } },
    ]);
    expect(reads).toEqual([undefined, true]);
    await session.close();
    await target.close();
  });
});

describe('worker child reads (WP-314h)', () => {
  const FAKE_CHILD = new URL('./fixtures/worker-child/fake-child.ts', import.meta.url);

  it('REQ-CH-011 AC4 the child answers runs, channel health and artifacts with events over IPC; a failed read names the read', async () => {
    const { spawnWorker } = await import('../src/local/child.ts');
    const worker = await spawnWorker(process.env, 'tenant-1', { script: FAKE_CHILD });
    try {
      expect(await worker.runs?.()).toEqual([{ trigger: 'manual', status: 'error' }]);
      expect(await worker.channelHealth?.(['c1'])).toEqual({ c1: { consecutiveFailures: 1 } });
      expect(await worker.artifacts({ events: true })).toEqual([{ id: 'a1', events: [] }]);
    } finally {
      await worker.stop();
    }
    const broken = await spawnWorker(process.env, 'broken', { script: FAKE_CHILD });
    try {
      await expect(broken.runs?.()).rejects.toThrow('reading runs failed: TypeError');
    } finally {
      await broken.stop();
    }
  });
});

describe('scenario stack worker (WP-314h)', () => {
  it('REQ-CH-011 AC4 the stack worker handle reads runs, health and events from the running worker, and through the API while a fault has it stopped', async () => {
    const { stackOpener } = await import('../src/local/stack.ts');
    const reads: string[] = [];
    let n = 0;
    const open = stackOpener(
      {},
      {
        startApi: async () => ({
          base: 'http://127.0.0.1:1',
          close: async () => {},
          artifacts: async (tenantId, read) => {
            reads.push(`api artifacts ${tenantId} ${read?.events === true}`);
            return [];
          },
          runs: async (tenantId) => {
            reads.push(`api runs ${tenantId}`);
            return [];
          },
          channelHealth: async (tenantId, ids) => {
            reads.push(`api health ${tenantId} ${ids.join()}`);
            return {};
          },
        }),
        deleteQueues: async () => {},
        startWorker: async () => {
          const id = ++n;
          return {
            stop: async () => {},
            kill: async () => {},
            artifacts: async (read) => {
              reads.push(`worker ${id} artifacts ${read?.events === true}`);
              return [];
            },
            runs: async () => {
              reads.push(`worker ${id} runs`);
              return [];
            },
            channelHealth: async (ids) => {
              reads.push(`worker ${id} health ${ids.join()}`);
              return {};
            },
          };
        },
      },
    );
    const stack = await open('token');
    const worker = await stack.startWorker('tenant-1');
    const readAll = async () => {
      await worker.artifacts({ events: true });
      await worker.runs?.();
      await worker.channelHealth?.(['c1']);
    };
    await readAll();
    await stack.setWorker?.('stopped');
    await readAll();
    await stack.setWorker?.('running');
    await readAll();
    expect(reads).toEqual([
      'worker 1 artifacts true',
      'worker 1 runs',
      'worker 1 health c1',
      'api artifacts tenant-1 true',
      'api runs tenant-1',
      'api health tenant-1 c1',
      'worker 2 artifacts true',
      'worker 2 runs',
      'worker 2 health c1',
    ]);
    await stack.close();
  });
});
