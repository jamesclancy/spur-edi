import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDbClient,
  type DbClient,
  generateApiKeyFor,
  hashApiKey,
  SEED_IDS,
  seed,
  seedDemoRoute,
  withTenant,
} from '@spur/db';
import { apiKey } from '@spur/db/schema';
import type { LogSink } from '@spur/engine';
import { demoRouteInput, type LocalWorker, startLocalWorker } from '@spur/worker/local';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type {} from '../../../packages/adapters-aws/test/global-setup.ts';
import type {} from '../../../packages/db/test/global-setup.ts';
import { migratedDatabase, type TestDatabase } from '../../../packages/db/test/helpers.ts';
import { main } from '../src/cli.ts';
import { spawnWorker, type WorkerLogLine } from '../src/local/child.ts';
import { inProcessApi } from '../src/local/env.ts';
import {
  type ApiInstance,
  holdoutQueueNames,
  type StackParts,
  scenarioEnv,
  sqsQueues,
  stackOpener,
} from '../src/local/stack.ts';
import { createLocalTarget } from '../src/local/target.ts';
import { tempRoot } from './helpers.ts';

// WP-314k on the compose services (Testcontainers, random host ports): every scenario gets its
// own queues on ElasticMQ, its own API instance in this process and its own worker child process,
// all on the `local` adapter set (`pnpm dev`). A `pnpm dev` worker runs on the default queues
// beside them and must see none of their jobs.

const FIXTURES = new URL('./fixtures/synthetic/', import.meta.url);
const ORDERS = await readFile(
  new URL('./fixtures/synthetic/sets/A/orders-to-json/inbound/orders.edi', import.meta.url),
);

let database: TestDatabase;
let owner: DbClient;
let app: DbClient;
let scratch: string;
let env: Record<string, string>;
let admin: ApiInstance;
let adminToken: string;
let devWorker: LocalWorker;
const devLines: string[] = [];
/** Bundles of acme's demo route, each with its own localdir folders. */
const bundles: Uint8Array[] = [];

const url = (c: TestDatabase['app']) =>
  `postgres://${c.user}:${encodeURIComponent(String(c.password))}@${c.host}:${c.port}/${c.database}`;
const pgConfig = (c: TestDatabase['app']) => ({
  host: c.host,
  port: c.port,
  database: c.database,
  user: c.user,
  password: c.password,
});

async function adminKey(tenantId: string = SEED_IDS.tenants.acme): Promise<string> {
  const keyId = randomUUID();
  const key = generateApiKeyFor(keyId);
  await withTenant(owner.db, tenantId, (tx) =>
    tx.insert(apiKey).values({
      id: keyId,
      tenantId,
      name: 'export',
      scopes: ['admin'],
      createdBy: SEED_IDS.users.admin,
      keyHash: hashApiKey(key),
    }),
  );
  return key;
}

async function gql<T>(
  key: string,
  query: string,
  variables: Record<string, unknown> = {},
  base: string = admin.base,
) {
  const response = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await response.json()) as { data: T; errors?: unknown };
  if (body.errors !== undefined) throw new Error(JSON.stringify(body.errors));
  return body.data;
}

/** Exports acme's configuration through the admin API and reads the zip back from S3. */
async function exportBundle(key: string): Promise<Uint8Array> {
  const data = await gql<{ exportConfig: { bundle: { id: string; downloadUrl?: string } } }>(
    key,
    'mutation { exportConfig(scope: { all: true }) { bundle { id downloadUrl } errors { code } } }',
  );
  const download = data.exportConfig.bundle.downloadUrl;
  if (download === undefined || download === null) throw new Error('no download url');
  const response = await fetch(download);
  return new Uint8Array(await response.arrayBuffer());
}

/** The local stack environment on this run's containers (default queue names). */
function stackEnv(): Record<string, string> {
  const id = randomUUID();
  const credentials = inject('s3Credentials');
  return {
    PATH: process.env.PATH ?? '',
    SPUR_RUNTIME: 'local',
    SPUR_DATABASE_URL: url(database.app),
    SPUR_AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    SPUR_AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
    SPUR_S3_ENDPOINT: inject('s3Endpoint'),
    SPUR_S3_BUCKET: `b-${id}`,
    SPUR_SQS_ENDPOINT: inject('sqsEndpoint'),
    SPUR_SQS_WAIT_SECONDS: '1',
    SPUR_QUEUE_VISIBILITY_SECONDS: '5',
    SPUR_DYNAMODB_ENDPOINT: inject('dynamoEndpoint'),
    SPUR_DYNAMODB_TABLE: `t-${id}`,
    SPUR_OPENSEARCH_URL: inject('opensearchUrl'),
    SPUR_SECRETS_FILE: join(scratch, 'secrets.env'),
    SPUR_AS2_STUB_DIR: join(scratch, 'as2'),
    SPUR_WATCH_STABLE_MS: '100',
    SPUR_WATCH_RESCAN_MS: '300',
  };
}

beforeAll(async () => {
  database = await migratedDatabase();
  owner = createDbClient(pgConfig(database.owner));
  app = createDbClient(pgConfig(database.app));
  await seed(owner.db);
  scratch = await mkdtemp(join(tmpdir(), 'spur-holdout-iso-'));
  await mkdir(join(scratch, 'as2'));
  env = stackEnv();

  // An API on queues of its own for the export, as an admin would use `pnpm dev`.
  adminToken = `admin-${randomUUID().slice(0, 8)}`;
  admin = await inProcessApi(scenarioEnv(env, adminToken));
  const key = await adminKey();
  for (const n of [1, 2]) {
    await seedDemoRoute(app.db, await demoRouteInput(join(scratch, `demo-${n}`)));
    if (n === 1) {
      await gql(
        key,
        `mutation ($input: ChannelInput!) { upsertChannel(input: $input) { errors { code } } }`,
        {
          input: {
            code: 'demo-http',
            name: 'Demo http-in',
            direction: 'IN',
            type: 'http-in',
            settings: { auth: 'apiKey' },
          },
        },
      );
    }
    bundles.push(await exportBundle(key));
  }

  // The `pnpm dev` worker on the default queues (spur-local-*). It serves globex, which has no
  // folders, so only a queue could bring it a scenario's work.
  const devLog = (level: string) => (event: string, fields?: Record<string, unknown>) =>
    void devLines.push(JSON.stringify({ level, event, ...fields }));
  const log: LogSink = { info: devLog('info'), warn: devLog('warn'), error: devLog('error') };
  devWorker = await startLocalWorker(
    { ...env, SPUR_WORKER_TENANTS: SEED_IDS.tenants.globex },
    { log, metrics: () => {}, housekeeping: false },
  );
});

afterAll(async () => {
  await devWorker?.stop();
  await admin?.close();
  await sqsQueues(env.SPUR_SQS_ENDPOINT)
    .delete(holdoutQueueNames(adminToken))
    .catch(() => {});
  await owner?.close();
  await app?.close();
  if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
});

/** Real stack parts that keep each worker's log lines and pid, by tenant. */
function recordingParts() {
  const logs = new Map<string, WorkerLogLine[]>();
  const pids: number[] = [];
  const spans: { tenant: string; start: number; end?: number }[] = [];
  const queues = sqsQueues(env.SPUR_SQS_ENDPOINT);
  const parts: StackParts = {
    startApi: inProcessApi,
    async startWorker(own, tenantId) {
      const lines: WorkerLogLine[] = [];
      logs.set(tenantId, lines);
      const worker = await spawnWorker(own, tenantId, { onLog: (l) => lines.push(l) });
      if (worker.pid !== undefined) pids.push(worker.pid);
      const span: { tenant: string; start: number; end?: number } = {
        tenant: tenantId,
        start: Date.now(),
      };
      spans.push(span);
      return {
        ...worker,
        stop: async () => {
          await worker.stop();
          span.end ??= Date.now();
        },
      };
    },
    deleteQueues: (names) => queues.delete(names),
  };
  return { parts, logs, pids, spans, queues };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * The queues left by this file's scenarios. Other test files of the run (WP-314o) share the
 * ElasticMQ container and make queues of their own at the same time.
 */
const ownQueues = (names: readonly string[]) =>
  names.filter((q) => /^spur-holdout-(one|two|broken|http-drop)-[0-9a-f]{8}-/.test(q));

const tenantsIn = (lines: readonly WorkerLogLine[]) =>
  new Set(lines.flatMap((l) => (typeof l.tenantId === 'string' ? [l.tenantId] : [])));

describe('WP-314k per-scenario queues, API and worker on the local target', () => {
  it('WP-314k AC1 AC2 AC4 AC6 two scenarios run in parallel, each on its own worker, beside a pnpm dev worker; nothing is left behind', async () => {
    const root = await tempRoot();
    const scenario = (name: string) => join(root, 'sets', 'A', name);
    for (const [i, name] of ['one', 'two'].entries()) {
      await cp(new URL('sets/A/orders-to-json/', FIXTURES), scenario(name), { recursive: true });
      await writeFile(join(scenario(name), 'bundle.zip'), bundles[i] as Uint8Array);
    }
    // A scenario whose setup fails after its stack started: a secret for a channel it lacks.
    await cp(new URL('sets/A/orders-to-json/', FIXTURES), scenario('broken'), { recursive: true });
    await writeFile(join(scenario('broken'), 'bundle.zip'), bundles[0] as Uint8Array);
    const manifestFile = join(scenario('broken'), 'scenario.json');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    await writeFile(
      manifestFile,
      JSON.stringify({ ...manifest, secrets: { 'no-such': { password: 'x' } } }),
    );

    const rec = recordingParts();
    const target = createLocalTarget({ db: app.db, openStack: stackOpener(env, rec.parts) });
    const out: string[] = [];
    const reportFile = join(await tempRoot(), 'report.json');
    const code = await main(
      ['run', '--scenarios', root, '--set', 'A', '--concurrency', '3', '--report', reportFile],
      { env: {}, out: (t) => out.push(t), err: (t) => out.push(t), target: async () => target },
    );
    if (code === 2) throw new Error(out.join(''));
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    // AC6: the report has the format 1 shape it always had.
    expect(report.sets[0]).toMatchObject({
      set: 'A',
      total: 3,
      passed: 2,
      failed: 1,
      critical: { total: 3, passed: 2 },
      failures: [
        { scenario: 'broken', symptoms: ['setup failed: the bundle has no channel no-such'] },
      ],
    });
    expect(code).toBe(1);

    // AC1: two workers, side by side, each consuming its own tenant's jobs only.
    // SPEC-Q-421: two exports of one demo route that differ only in their folders stand in for
    // one bundle with bound folders until bindings (WP-314g) land.
    expect(rec.logs.size).toBe(2);
    const [a, b] = rec.spans;
    expect(a && b && a.start < (b.end ?? 0) && b.start < (a.end ?? 0)).toBe(true);
    for (const [tenant, lines] of rec.logs) {
      expect([...tenantsIn(lines)]).toEqual([tenant]);
      expect(lines.some((l) => l.event === 'stage.done' && l.tenantId === tenant)).toBe(true);
    }
    // AC2: the pnpm dev worker never names a scenario tenant.
    for (const tenant of rec.logs.keys()) {
      expect(devLines.some((l) => l.includes(tenant))).toBe(false);
    }
    // AC4: no scenario queue and no worker process remains, the failed setup's included.
    expect(ownQueues(await rec.queues.list())).toEqual([]);
    expect(rec.pids.filter(alive)).toEqual([]);
  });

  it("WP-314g AC7 SPEC-Q-421 one bundle whose channels are bound to different folders runs as two scenarios at once, neither seeing the other's files", async () => {
    const root = await tempRoot();
    const bound = join(scratch, 'bound');
    for (const name of ['one', 'two']) {
      const folder = join(root, 'sets', 'A', name);
      await cp(new URL('sets/A/orders-to-json/', FIXTURES), folder, { recursive: true });
      // One bundle for both: the first export of the demo route.
      await writeFile(join(folder, 'bundle.zip'), bundles[0] as Uint8Array);
      const manifestFile = join(folder, 'scenario.json');
      const { inbound, ...manifest } = JSON.parse(await readFile(manifestFile, 'utf8'));
      const own = join(bound, '{scenario}');
      await writeFile(
        manifestFile,
        JSON.stringify({
          ...manifest,
          format: 2,
          steps: inbound.map((i: Record<string, unknown>) => ({ do: 'drop', ...i })),
          channels: {
            'demo-in': {
              settings: { folder: join(own, 'in') },
              prepare: { folders: [own, join(own, 'in'), join(own, 'out')] },
            },
            'demo-out': { settings: { folder: join(own, 'out') } },
          },
        }),
      );
    }

    const rec = recordingParts();
    const target = createLocalTarget({ db: app.db, openStack: stackOpener(env, rec.parts) });
    const out: string[] = [];
    const reportFile = join(await tempRoot(), 'report.json');
    const code = await main(
      ['run', '--scenarios', root, '--set', 'A', '--concurrency', '2', '--report', reportFile],
      { env: {}, out: (t) => out.push(t), err: (t) => out.push(t), target: async () => target },
    );
    if (code === 2) throw new Error(out.join(''));
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    // Each passes, so each found its one output file and nothing it did not expect.
    expect(report.sets[0]).toMatchObject({ set: 'A', total: 2, passed: 2, failures: [] });
    expect(code).toBe(0);
    // At once: each worker started before the other stopped, each on its own tenant's jobs.
    const [a, b] = rec.spans;
    expect(a && b && a.start < (b.end ?? 0) && b.start < (a.end ?? 0)).toBe(true);
    for (const [tenant, lines] of rec.logs) {
      expect([...tenantsIn(lines)]).toEqual([tenant]);
      expect(lines.some((l) => l.event === 'stage.done' && l.tenantId === tenant)).toBe(true);
    }
    // The bound folders are gone, and the bundle's own folders took no file.
    expect(await readdir(bound)).toEqual([]);
    for (const folder of ['inbound', 'outbound']) {
      const names = await readdir(join(scratch, 'demo-1', folder)).catch(() => []);
      expect(names).toEqual([]);
    }
  });

  it('WP-314k AC3 AC4 an http-in drop reaches the scenario API, and its ingest job the scenario worker; closing the target cleans up', async () => {
    const rec = recordingParts();
    const target = createLocalTarget({ db: app.db, openStack: stackOpener(env, rec.parts) });
    const session = await target.open({
      name: 'http drop',
      bundle: bundles[1] as Uint8Array,
      secrets: { 'demo-http': { apiKey: 'holdout-http-key' } },
      channels: ['demo-in', 'demo-out'],
    });
    const tenantId = session.tenantId;
    // The scenario's own API instance answers GraphQL for its tenant.
    expect(session.apiBase).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(session.apiBase).not.toBe(admin.base);
    const { channels } = await gql<{ channels: { id: string; code: string }[] }>(
      await adminKey(tenantId),
      'query { channels { id code } }',
      {},
      session.apiBase,
    );
    const row = channels.find((c) => c.code === 'demo-http');
    const response = await fetch(`${session.apiBase}/inbound/${tenantId}/${row?.id}`, {
      method: 'POST',
      headers: { 'x-spur-api-key': 'holdout-http-key', 'content-type': 'application/edifact' },
      body: ORDERS,
    });
    expect(response.status).toBe(202);
    const lines = () => rec.logs.get(tenantId) ?? [];
    const until = Date.now() + 60_000;
    // The bundle routes nothing from demo-http, so the job's stage may end in an error: what
    // counts is which worker took it from which queue.
    const took = (l: WorkerLogLine) => l.tenantId === tenantId && typeof l.stage === 'string';
    while (!lines().some(took)) {
      if (Date.now() > until) {
        throw new Error(
          `the scenario worker took no job: ${JSON.stringify(lines().map((l) => [l.level, l.event, l.errorName, l.code]))}`,
        );
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    const artifacts = await session.artifacts();
    expect(artifacts.some((x) => x.kind === 'file' && x.channel === 'demo-http')).toBe(true);
    expect(devLines.some((l) => l.includes(tenantId))).toBe(false);

    // Ctrl-C closes the target with the session still open.
    await target.close();
    expect(rec.pids.filter(alive)).toEqual([]);
    expect(ownQueues(await rec.queues.list())).toEqual([]);
  });
});
