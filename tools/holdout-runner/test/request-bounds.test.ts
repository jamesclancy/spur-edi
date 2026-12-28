import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { parseTargetConfig } from '../src/aws/config.ts';
import { createAwsTarget } from '../src/aws/target.ts';
import { persistedManifest } from '../src/documents.ts';
import { createApiClient, graphqlAnswer } from '../src/local/api.ts';
import { guardDriver, type TwinChannel, type TwinDriver } from '../src/local/twins/driver.ts';
import { createFtpDriver, type FtpTwinClient } from '../src/local/twins/ftp.ts';
import { createSftpDriver, type SftpTwinClient } from '../src/local/twins/sftp.ts';
import { localWorkerStarter, retireInboundChannels } from '../src/local/worker.ts';
import { loadScenarios } from '../src/manifest.ts';
import { runScenario } from '../src/runner.ts';
import { type ScenarioSetup, type Session, SetupError, type Target } from '../src/target.ts';
import { OUTPUT, tempRoot, v2, writeScenario } from './helpers.ts';

// WP-608j: every call the holdout runner makes ends: it answers, fails with a named reason after a
// bounded time, or fails at once when its session or target closes.

const URL_ = 'https://api.staging.example.test/graphql';
const KEY = 'spur_b608jsecretkey';
const QUERY = 'query HoldoutArtifactIds($filter: F) { artifacts { id } }';
const never = <T>(): Promise<T> => new Promise<T>(() => {});

afterEach(() => {
  vi.useRealTimers();
});

/** AC8: `startLocalWorker` replaced by `startedWorker`, to test `localWorkerStarter().stop()`. */
const workerStart = vi.hoisted(() => ({
  worker: undefined as unknown,
}));
vi.mock('@spur/worker/local', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@spur/worker/local')>()),
  startLocalWorker: async () => workerStart.worker,
}));

/** The message of a rejection, or a failure when the promise does not reject. */
async function rejection(promise: Promise<unknown>): Promise<SetupError> {
  const error = await promise.then(
    () => new Error('resolved'),
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(SetupError);
  return error as SetupError;
}

/** Nothing of the request may reach a message (REQ-SEC-001). */
function safeMessage(message: string): void {
  for (const value of [URL_, 'staging.example', KEY, 'b608j-variable', 'artifacts { id }']) {
    expect(message).not.toContain(value);
  }
}

describe('WP-608j AC1 API request bounds', () => {
  const calls = {
    client: (fetchFn: typeof fetch, signal?: AbortSignal) =>
      createApiClient(URL_, KEY, fetchFn, undefined, { signal }).request(
        QUERY,
        { filter: 'b608j-variable' },
        z.unknown(),
      ),
    answer: (fetchFn: typeof fetch, signal?: AbortSignal) =>
      graphqlAnswer(URL_, KEY, QUERY, { filter: 'b608j-variable' }, fetchFn, undefined, {
        signal,
      }),
  };
  for (const [name, call] of Object.entries(calls)) {
    it(`WP-608j AC1 REQ-SEC-001 ${name}: an answer that never comes fails after the bound with TIMEOUT`, async () => {
      vi.useFakeTimers();
      const pending = rejection(call(() => never()));
      await vi.advanceTimersByTimeAsync(30_000);
      const error = await pending;
      expect(error.message).toBe('HoldoutArtifactIds failed (TIMEOUT after 30 s)');
      safeMessage(error.message);
    });

    it(`WP-608j AC1 REQ-SEC-001 ${name}: headers that come with a body that never ends fail the same way`, async () => {
      vi.useFakeTimers();
      const body = new ReadableStream({ start() {} });
      const pending = rejection(call(async () => new Response(body, { status: 200 })));
      await vi.advanceTimersByTimeAsync(29_999);
      let settled = false;
      void pending.finally(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const error = await pending;
      expect(error.message).toBe('HoldoutArtifactIds failed (TIMEOUT after 30 s)');
      safeMessage(error.message);
    });

    it(`WP-608j AC1 REQ-SEC-001 ${name}: a request whose signal aborts fails at once with SESSION_CLOSED`, async () => {
      const controller = new AbortController();
      let seen: AbortSignal | undefined;
      const pending = rejection(
        call(async (_url, init) => {
          seen = init?.signal ?? undefined;
          return never();
        }, controller.signal),
      );
      await Promise.resolve();
      controller.abort();
      const error = await pending;
      expect(error.message).toBe('HoldoutArtifactIds failed (SESSION_CLOSED)');
      expect(seen?.aborted).toBe(true);
      safeMessage(error.message);
    });
  }
});

const CONFIG = parseTargetConfig(
  JSON.stringify({
    apiUrl: URL_,
    migrate: { functionName: 'spur-staging-migrate', region: 'eu-west-1' },
    runnerEmail: 'holdout-runner@example.test',
    twins: {},
  }),
);
const MANIFEST = persistedManifest();

/**
 * A remote API for the `aws` target: one tenant per create-tenant, two channels, and the clean-up
 * operations. `hold` names operations whose requests never get an answer.
 */
function remote(outType = 'mem') {
  const hold = new Set<string>();
  const held: string[] = [];
  const done: string[] = [];
  let heldNow: () => void = () => {};
  const invoke = async () => ({
    payload: JSON.stringify({
      command: 'create-tenant',
      tenantId: randomUUID(),
      slug: 'holdout-b608j',
      created: true,
      adminAssigned: true,
      apiKey: `spur_${randomUUID().replaceAll('-', '')}`,
    }),
  });
  const settings = {
    host: 'twin.example.test',
    username: 'spur',
    hostKeys: ['SHA256:b608j'],
    outboundPath: '/out',
  };
  const answers: Record<string, (v: Record<string, unknown>) => unknown> = {
    HoldoutUpload: () => ({
      createUpload: { uploadKey: 'k', url: 'https://blobs.example.test/put', headers: {} },
    }),
    HoldoutPreview: () => ({ previewConfigImport: { diffHash: 'h' } }),
    HoldoutApply: () => ({ applyConfigImport: { run: { id: 'r', status: 'OK' }, errors: [] } }),
    HoldoutChannels: () => ({
      channels: [
        { id: 'c-out', code: 'out', name: 'out', direction: 'OUT', type: outType, settings },
      ],
    }),
    HoldoutSecret: () => ({ setChannelSecret: { errors: [] } }),
    HoldoutArtifactIds: () => ({
      artifacts: { pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
    }),
    HoldoutCleanupChannels: () => ({
      channels: [{ id: 'c-out', code: 'out', name: 'out', active: true }],
    }),
    HoldoutBind: () => ({ upsertChannel: { errors: [] } }),
    HoldoutApiKeys: () => ({ apiKeys: [{ id: 'k1', name: 'Holdout runner', revokedAt: null }] }),
    HoldoutRevokeKey: () => ({ revokeApiKey: { errors: [] } }),
  };
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url === 'https://blobs.example.test/put') return new Response(null, { status: 200 });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const text = MANIFEST[String(body.documentId)] ?? '';
    const op = /(?:query|mutation)\s+(\w+)/.exec(text)?.[1] ?? '';
    if (hold.has(op)) {
      held.push(op);
      heldNow();
      // Never answered, whatever its signal does: the bound must end it on its own.
      return never();
    }
    done.push(op);
    const variables = (body.variables ?? {}) as Record<string, unknown>;
    return Response.json({ data: answers[op]?.(variables) });
  };
  /** Resolves when `op` has a request held open. */
  const holding = (op: string) =>
    new Promise<void>((resolve) => {
      heldNow = () => {
        if (held.includes(op)) resolve();
      };
    });
  return { hold, held, done, fetchFn, invoke, holding };
}

const setup = (name: string, channels: string[] = []): ScenarioSetup => ({
  name,
  bundle: new Uint8Array([1]),
  secrets: channels.includes('out') ? { out: { password: 'b608j-twin-password' } } : {},
  channels,
});

/**
 * An sftp client whose list number `lists + 1` never settles (the others answer at once), and
 * whose `end()` never settles.
 */
function hangingSftp(lists = 0): {
  factory: () => SftpTwinClient;
  listing: Promise<void>;
  destroyed: () => number;
} {
  let left = lists;
  let destroyed = 0;
  let listed: () => void = () => {};
  const listing = new Promise<void>((resolve) => {
    listed = resolve;
  });
  const client: SftpTwinClient = {
    connect: async () => undefined,
    exists: async () => 'd',
    mkdir: async () => undefined,
    list: () => {
      if (left-- !== 0) return Promise.resolve([]);
      listed();
      return never();
    },
    put: async () => undefined,
    rename: async () => undefined,
    get: async () => Buffer.alloc(0),
    delete: async () => undefined,
    rmdir: async () => undefined,
    end: () => never(),
    destroy: () => {
      destroyed++;
    },
  };
  return { factory: () => client, listing, destroyed: () => destroyed };
}

/** `promise`, or a failure after `ms` of real time. */
const inside = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`not within ${ms} ms`)), ms),
    ),
  ]);

describe('WP-608j AC2 session reads end on close', () => {
  it('WP-608j AC2 REQ-SEC-005 Q-883 a pending artifacts request and a pending sftp list reject with SESSION_CLOSED when the session closes; the clean-up still runs', async () => {
    const api = remote('sftp');
    // `prepare` lists once; the scenario's own list is the one held.
    const sftp = hangingSftp(1);
    const target = createAwsTarget({
      config: CONFIG,
      invoke: api.invoke,
      fetch: api.fetchFn,
      twins: { sftp: () => createSftpDriver(sftp.factory) },
    });
    const session = await target.open(setup('b608j-close', ['out']));
    api.hold.add('HoldoutArtifactIds');
    const holding = api.holding('HoldoutArtifactIds');
    const artifacts = rejection(session.artifacts());
    const outbound = rejection(session.outbound('out'));
    await holding;
    await sftp.listing;
    const closed = session.close();
    const [a, o] = await inside(Promise.all([artifacts, outbound]), 1_000);
    expect(a.message).toBe('artifacts failed (SESSION_CLOSED)');
    expect(o.message).toBe('outbound failed (SESSION_CLOSED)');
    expect(await inside(closed, 9_000)).toEqual({ cleanup: [] });
    // The close-down kept its own client: channels deactivated, the key revoked.
    expect(api.done).toEqual(expect.arrayContaining(['HoldoutBind', 'HoldoutRevokeKey']));
    expect(sftp.destroyed()).toBe(1);
  });
});

const channel = (type: string, code = 'out'): TwinChannel => ({
  id: `c-${code}`,
  code,
  direction: 'out',
  type,
  settings: {
    host: 'twin.example.test',
    username: 'spur',
    hostKeys: ['SHA256:b608j'],
    outboundPath: '/out',
  },
});

describe('WP-608j AC3 twin driver calls settle on close', () => {
  it('WP-608j AC3 sftp: with a list and an end that never settle, close returns within its bound, the list rejects naming the channel, and a later call is refused', async () => {
    vi.useFakeTimers();
    const sftp = hangingSftp();
    const driver = createSftpDriver(sftp.factory);
    const secrets = { password: 'b608j-twin-password' };
    const list = rejection(driver.list(channel('sftp'), secrets));
    await vi.advanceTimersByTimeAsync(0);
    let closed = false;
    void driver.close().then(() => {
      closed = true;
    });
    const error = await list;
    expect(error.message).toBe('channel out: the sftp twin closed before list the location ended');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(closed).toBe(true);
    expect(sftp.destroyed()).toBe(1);
    const later = await rejection(driver.drop(channel('sftp'), secrets, 'a.edi', new Uint8Array()));
    expect(later.message).toBe('channel out: the sftp twin is closed (drop a file)');
  });

  it('WP-608j AC3 sftp: a call past its operation bound fails naming the channel, type and step, and its connection is dropped', async () => {
    vi.useFakeTimers();
    const sftp = hangingSftp();
    const driver = createSftpDriver(sftp.factory, { operationMs: 60_000 });
    const list = rejection(driver.list(channel('sftp'), { password: 'p' }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await list).message).toBe(
      'channel out: the sftp twin did not answer list the location within 60 s',
    );
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sftp.destroyed()).toBe(1);
  });

  it('WP-608j AC3 ftp: a pending list rejects on close, close returns, and a later call is refused', async () => {
    let closes = 0;
    const client = {
      access: async () => undefined,
      list: () => never(),
      close: () => {
        closes++;
      },
    } as unknown as FtpTwinClient;
    const driver = createFtpDriver(() => client);
    const ftp = { ...channel('ftp'), settings: { host: 'h', username: 'u', outboundPath: '/o' } };
    const list = rejection(driver.list(ftp, { password: 'p' }));
    await new Promise((r) => setTimeout(r, 0));
    await inside(driver.close(), 1_000);
    expect((await list).message).toBe(
      'channel out: the ftp twin closed before list the location ended',
    );
    expect(closes).toBe(1);
    expect((await rejection(driver.list(ftp, { password: 'p' }))).message).toBe(
      'channel out: the ftp twin is closed (list the location)',
    );
  });

  it('WP-608j AC3 every other driver (guardDriver): a call that never answers settles on close; close is bounded when the driver close never returns', async () => {
    vi.useFakeTimers();
    const inner: TwinDriver = {
      needsSecret: false,
      claimKey: () => 'k',
      prepare: () => never(),
      drop: () => never(),
      list: () => never(),
      clean: () => never(),
      close: () => never(),
    };
    const driver = guardDriver(inner, { operationMs: 1_000, closeMs: 3_000 });
    const timedOut = rejection(driver.clean(channel('http-out'), {}));
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await timedOut).message).toBe(
      'channel out: the http-out twin did not answer clean within 1 s',
    );
    const drop = rejection(driver.drop(channel('http-out'), {}, 'a', new Uint8Array()));
    let closed = false;
    void driver.close().then(() => {
      closed = true;
    });
    expect((await drop).message).toBe(
      'channel out: the http-out twin closed before drop a file ended',
    );
    await vi.advanceTimersByTimeAsync(3_000);
    expect(closed).toBe(true);
  });
});

/** A session whose reads answer nothing until it closes; the target closes it on `close`. */
function closingTarget(): Target & { opened: Promise<void> } {
  const controller = new AbortController();
  let opened: () => void = () => {};
  const openedP = new Promise<void>((resolve) => {
    opened = resolve;
  });
  // As the real session since the post-close change: a call started after the close runs on,
  // bounded by its request bound (up to 30 s), so it does not answer within the test's 10 s.
  // Only the runner's own checks can end the scenario promptly.
  const read = <T>(): Promise<T> =>
    controller.signal.aborted ? new Promise<T>(() => {}) : Promise.resolve([] as T);
  return {
    opened: openedP,
    async open(): Promise<Session> {
      opened();
      return {
        tenantId: 't',
        outboundChannels: ['out'],
        signal: controller.signal,
        drop: () => read(),
        outbound: () => read(),
        artifacts: () => read(),
        close: async () => {},
      };
    },
    async close() {
      controller.abort();
    },
  };
}

describe('WP-608j AC4 the run settles after target.close()', () => {
  const cases: [string, Record<string, unknown>][] = [
    [
      'in its settle period',
      v2({
        expect: { artifacts: [] },
        settleSeconds: 3_000,
        timeBudgetSeconds: 3_600,
      }),
    ],
    [
      'in a step delay',
      v2({
        steps: [{ do: 'drop', channel: 'in', file: 'inbound/orders.edi', delaySeconds: 3_000 }],
        expect: { artifacts: [] },
        timeBudgetSeconds: 3_600,
      }),
    ],
    [
      'in a wait step',
      v2({
        steps: [
          {
            do: 'wait',
            until: { artifacts: [{ match: { kind: 'file' }, status: 'ok' }] },
          },
        ],
        expect: { artifacts: [] },
        timeBudgetSeconds: 3_600,
      }),
    ],
  ];
  for (const [where, over] of cases) {
    it(`WP-608j AC4 a scenario ${where}, with most of a long budget left, ends within 10 s of target.close()`, async () => {
      const root = await tempRoot();
      await writeScenario(root, 'b608j-long', over, { 'expected/order.json': OUTPUT });
      const [scenario] = await loadScenarios(root);
      const target = closingTarget();
      const running = runScenario(target, scenario as never, { pollMs: 20 });
      await target.opened;
      // Into the settle period, step delay or wait loop.
      await new Promise((r) => setTimeout(r, 200));
      await target.close();
      const started = Date.now();
      const result = await inside(running, 10_000);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(result.passed).toBe(false);
    });
  }

  it('WP-608j AC4 a setup waiting on a twin location claim held by an open session gives up when the target closes, and close() resolves', async () => {
    const api = remote();
    let claims = 0;
    let secondClaim: () => void = () => {};
    const claimed = new Promise<void>((resolve) => {
      secondClaim = resolve;
    });
    const mem = (): TwinDriver => ({
      needsSecret: false,
      claimKey: () => {
        if (++claims === 2) queueMicrotask(secondClaim);
        return 'mem://shared/out';
      },
      prepare: async () => {},
      drop: async () => {},
      list: async () => [],
      clean: async () => {},
      close: async () => {},
    });
    const target = createAwsTarget({
      config: CONFIG,
      invoke: api.invoke,
      fetch: api.fetchFn,
      twins: { mem },
    });
    await target.open(setup('b608j-first', ['out']));
    const second = rejection(target.open(setup('b608j-second', ['out'])));
    await claimed;
    await inside(target.close(), 9_000);
    expect((await second).message).toBe('the run was interrupted before the scenario started');
  });
});

describe('WP-608j AC5 reads bounded by the deadline', () => {
  it('WP-608j AC5 a scenario whose every read takes longer than the request bound fails with TIMEOUT no later than its deadline plus one request bound', async () => {
    const root = await tempRoot();
    await writeScenario(root, 'b608j-slow', { timeBudgetSeconds: 20 });
    const [scenario] = await loadScenarios(root);
    vi.useFakeTimers();
    let reading: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const target: Target = {
      async open(): Promise<Session> {
        return {
          tenantId: 't',
          outboundChannels: ['out'],
          drop: async () => {},
          outbound: () => {
            reading();
            return never();
          },
          artifacts: () => never(),
          close: async () => {},
        };
      },
      async close() {},
    };
    const start = Date.now();
    let ended: number | undefined;
    const running = runScenario(target, scenario as never, { readBoundMs: 30_000 }).finally(() => {
      ended = Date.now();
    });
    // The first read is pending: from here only the fake clock moves the scenario on.
    await reached;
    await vi.advanceTimersByTimeAsync(49_000);
    expect(ended).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_100);
    const result = await running;
    expect(result.symptoms).toEqual([
      'reading the stack failed: the reads did not end within the time budget (TIMEOUT after 30 s)',
    ]);
    expect((ended ?? Number.POSITIVE_INFINITY) - start).toBeLessThanOrEqual(20_000 + 30_000 + 100);
  });
});

describe('WP-608j AC8 the aws-target flakes: work left on the shared stand-in runtime', () => {
  it('WP-608j AC8 a finished tenant is published without its inbound channels, so a poll tick of it left in the shared queue finds no channel', async () => {
    const published: { tenantId: string; config: { channels: { id: string }[] } }[] = [];
    const config = {
      version: 3,
      channels: [
        { id: 'c-in', direction: 'in' },
        { id: 'c-out', direction: 'out' },
      ],
    };
    const configSnapshots = {
      current: async () => config,
      publish: async (tenantId: string, next: typeof config) => {
        published.push({ tenantId, config: next });
        return 4;
      },
    };
    await retireInboundChannels({ configSnapshots } as never, 'tenant-done');
    expect(published).toEqual([
      {
        tenantId: 'tenant-done',
        config: { version: 3, channels: [{ id: 'c-out', direction: 'out' }] },
      },
    ]);
  });

  it("WP-608j AC8 stopping a scenario's worker on a shared runtime retires its inbound channels before the worker stops", async () => {
    const order: string[] = [];
    let config = {
      version: 3,
      channels: [
        { id: 'c-in', direction: 'in' },
        { id: 'c-out', direction: 'out' },
      ],
    };
    const adapters = {
      clock: { now: () => new Date('2026-12-27T00:00:00Z') },
      schedules: { remove: async (id: string) => void order.push(`unschedule ${id}`) },
      configSnapshots: {
        current: async () => config,
        publish: async (tenantId: string, next: typeof config) => {
          order.push(`publish ${tenantId}`);
          config = next;
          return 4;
        },
      },
    };
    workerStart.worker = {
      runtime: { adapters },
      stop: async () => void order.push('worker stop'),
    };
    const start = localWorkerStarter({
      env: {},
      db: {} as never,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      runtime: { adapters } as never,
    });
    const worker = await start('tenant-done');
    await worker.stop();
    expect(config.channels).toEqual([{ id: 'c-out', direction: 'out' }]);
    expect(order.indexOf('publish tenant-done')).toBeGreaterThan(-1);
    expect(order.indexOf('publish tenant-done')).toBeLessThan(order.indexOf('worker stop'));
  });
});
