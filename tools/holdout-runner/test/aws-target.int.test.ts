import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LambdaInvoke } from '@spur/adapters-aws';
import { SystemClock } from '@spur/adapters-local';
import { startLocalServer } from '@spur/api/src/node-adapter.ts';
import { buildApi } from '@spur/api/src/wiring.ts';
import {
  createDbClient,
  createTenantWithAdmin,
  type DbClient,
  DEMO_IDS,
  generateApiKeyFor,
  hashApiKey,
  SEED_IDS,
  seed,
  seedDemoRoute,
  withTenant,
} from '@spur/db';
import { apiKey, appUser } from '@spur/db/schema';
import type { LogSink } from '@spur/engine';
import { buildLocalRuntime, demoRouteInput, type LocalRuntime } from '@spur/worker/local';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {} from '../../../packages/db/test/global-setup.ts';
import { migratedDatabase, type TestDatabase } from '../../../packages/db/test/helpers.ts';
import { parseTargetConfig } from '../src/aws/config.ts';
import { createAwsTarget } from '../src/aws/target.ts';
import { main } from '../src/cli.ts';
import { createLocalTarget } from '../src/local/target.ts';
import { localWorkerStarter } from '../src/local/worker.ts';
import type { Target } from '../src/target.ts';
import { tempRoot } from './helpers.ts';

// WP-608d AC1, the offline proof (Q-690): the `aws` target against the local API as a stand-in
// remote. One API on a random port and the WP-310 worker on one memory adapter set
// (`pnpm dev:lite`), the API loading the runner's persisted-document manifest; tenants come from
// a create-tenant stand-in calling the WP-606b repository function as the owner, as the migrate
// function does; the twin is the compose SFTP server. The same fixture scenarios, written for this
// test, run with --target local and --target aws and must give the same results.

const silent: LogSink = { info() {}, warn() {}, error() {} };
const FIXTURE = new URL('./fixtures/synthetic/sets/B/orders-sftp/', import.meta.url);
const SFTP_USER = 'spur';
const SFTP_PASSWORD = 'int-test-sftp-password';
const MANIFEST = fileURLToPath(new URL('../persisted-documents.json', import.meta.url));
const RUNNER_EMAIL = `holdout-runner-${randomUUID().slice(0, 8)}@example.test`;

let database: TestDatabase;
let owner: DbClient;
let app: DbClient;
let runtime: LocalRuntime;
let api: ReturnType<typeof buildApi>;
let apiServer: Server;
let blobServer: Server;
let apiUrl: string;
let demoRoot: string;
let env: Record<string, string>;
let bundle: Uint8Array;
let sftp: StartedTestContainer;

/** The atmoz/sftp image pinned in docker/compose.yaml, with its host key fingerprints. */
async function startSftp(): Promise<{ container: StartedTestContainer; hostKeys: string[] }> {
  const compose = readFileSync(new URL('../../../docker/compose.yaml', import.meta.url), 'utf8');
  const image = /^ {2}sftp:\n {4}image: (\S+)$/m.exec(compose)?.[1];
  if (image === undefined) throw new Error('docker/compose.yaml has no sftp image');
  const container = await new GenericContainer(image)
    .withCommand([`${SFTP_USER}:${SFTP_PASSWORD}:1001::upload`])
    .withExposedPorts(22)
    .withWaitStrategy(Wait.forLogMessage(/Server listening on/))
    .start();
  const prints = await container.exec([
    'sh',
    '-c',
    'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done',
  ]);
  return {
    container,
    hostKeys: [...prints.output.matchAll(/SHA256:[A-Za-z0-9+/]{43}/g)].map((m) => m[0]),
  };
}

const url = (c: TestDatabase['app']) =>
  `postgres://${c.user}:${encodeURIComponent(String(c.password))}@${c.host}:${c.port}/${c.database}`;
const pgConfig = (c: TestDatabase['app']) => ({
  host: c.host,
  port: c.port,
  database: c.database,
  user: c.user,
  password: c.password,
});

/** Serves the presigned PUTs of the folder blob store (what the S3 server does under pnpm dev). */
async function startBlobServer(): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    const key = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname.slice(1));
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      runtime.adapters.blobs
        .put(key, Buffer.concat(chunks), {
          tenantId: key.split('/')[1] ?? '',
          artifactId: randomUUID(),
          contentType: 'application/zip',
        })
        .then(() => res.writeHead(200).end())
        .catch(() => res.writeHead(500).end());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** A GraphQL request as an admin of acme, the tenant of the demo route. */
async function asAcme<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const keyId = randomUUID();
  const key = generateApiKeyFor(keyId);
  await withTenant(owner.db, SEED_IDS.tenants.acme, (tx) =>
    tx.insert(apiKey).values({
      id: keyId,
      tenantId: SEED_IDS.tenants.acme,
      name: 'export',
      scopes: ['admin'],
      createdBy: SEED_IDS.users.admin,
      keyHash: hashApiKey(key),
    }),
  );
  const response = await fetch(apiUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await response.json()) as { data: T; errors?: unknown };
  if (body.errors !== undefined) throw new Error(`GraphQL errors: ${JSON.stringify(body.errors)}`);
  return body.data;
}

/** Moves acme's demo channels onto the SFTP twin (inbound polled every second), exports them. */
async function sftpDemoBundle(hostKeys: string[]): Promise<Uint8Array> {
  const connection = {
    host: sftp.getHost(),
    port: sftp.getMappedPort(22),
    username: SFTP_USER,
    hostKeys,
  };
  for (const [id, code, direction, settings] of [
    [
      DEMO_IDS.channels.in,
      'demo-in',
      'IN',
      { ...connection, inboundPath: '/upload/in', minAgeSeconds: 0, postAction: 'delete' },
    ],
    [DEMO_IDS.channels.out, 'demo-out', 'OUT', { ...connection, outboundPath: '/upload/out' }],
  ] as const) {
    const data = await asAcme<{ upsertChannel: { errors: unknown[] } }>(
      `mutation ($input: ChannelInput!) { upsertChannel(input: $input) { errors { code } } }`,
      {
        input: {
          id,
          code,
          name: code,
          direction,
          type: 'sftp',
          settings,
          ...(direction === 'IN' ? { scheduleCron: '* * * * * *' } : {}),
        },
      },
    );
    expect(data.upsertChannel.errors).toEqual([]);
  }
  const data = await asAcme<{ exportConfig: { bundle: { id: string } } }>(
    'mutation { exportConfig(scope: { all: true }) { bundle { id } errors { code } } }',
  );
  const stream = await runtime.adapters.blobs.get(
    `t/${SEED_IDS.tenants.acme}/bundles/${data.exportConfig.bundle.id}.zip`,
  );
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

beforeAll(async () => {
  database = await migratedDatabase();
  owner = createDbClient(pgConfig(database.owner));
  app = createDbClient(pgConfig(database.app));
  await seed(owner.db);
  // The staging runner user: signed in once, so its email is verified (REQ-SEC-013, Q-698).
  await owner.db.insert(appUser).values({
    id: randomUUID(),
    oidcSubject: randomUUID(),
    email: RUNNER_EMAIL,
    name: 'Holdout runner',
  });
  demoRoot = await mkdtemp(join(tmpdir(), 'spur-holdout-aws-'));
  await seedDemoRoute(app.db, await demoRouteInput(demoRoot));
  const blobs = await startBlobServer();
  blobServer = blobs.server;
  env = {
    SPUR_RUNTIME: 'memory',
    SPUR_DATABASE_URL: url(database.app),
    SPUR_BLOB_DIR: join(demoRoot, 'blobs'),
    SPUR_PRESIGN_BASE_URL: blobs.base,
    SPUR_QUEUE_POLL_MS: '5',
    SPUR_QUEUE_VISIBILITY_SECONDS: '1',
  };
  runtime = await buildLocalRuntime('memory', env, { logger: silent });
  // The stand-in API trusts the runner's manifest, as the staging API is to (Q-867).
  api = buildApi(
    { ...env, PORT: '0', SPUR_PERSISTED_DOCUMENTS: MANIFEST },
    silent,
    runtime.adapters,
  );
  apiServer = await startLocalServer({ graphql: api.yoga, port: 0, host: '127.0.0.1' });
  apiUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}/graphql`;
  const started = await startSftp();
  sftp = started.container;
  bundle = await sftpDemoBundle(started.hostKeys);
});

afterAll(async () => {
  apiServer?.close();
  blobServer?.close();
  await api?.close();
  await runtime?.close();
  await owner?.close();
  await app?.close();
  await sftp?.stop();
  if (demoRoot !== undefined) await rm(demoRoot, { recursive: true, force: true });
});

/** Two fixture scenarios on the SFTP twin: one that passes, one whose expectation cannot hold. */
async function fixtureSet(): Promise<string> {
  const root = await tempRoot();
  for (const name of ['aws-orders-pass', 'aws-orders-wrong']) {
    const folder = join(root, 'sets', 'B', name);
    await cp(FIXTURE, folder, { recursive: true });
    await writeFile(join(folder, 'bundle.zip'), bundle);
    const file = join(folder, 'scenario.json');
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    for (const secret of Object.values(manifest.secrets) as { password: string }[]) {
      secret.password = SFTP_PASSWORD;
    }
    if (name === 'aws-orders-wrong') {
      // An outbound file the route never writes: the same symptom on any target, however fast.
      manifest.expect = {
        outbound: [{ ...manifest.expect.outbound[0], name: 'never-*.json' }],
        extraOutbound: [{ channel: 'demo-out', name: '*' }],
      };
      manifest.timeBudgetSeconds = 10;
    }
    await writeFile(file, JSON.stringify(manifest));
  }
  return root;
}

async function run(root: string, argv: string[], target: Target) {
  const out: string[] = [];
  const reportFile = join(await tempRoot(), 'report.json');
  const code = await main(['run', '--scenarios', root, '--report', reportFile, ...argv], {
    env: {},
    out: (t) => out.push(t),
    err: (t) => out.push(t),
    target: async () => target,
  });
  if (code === 2) throw new Error(out.join(''));
  const report = JSON.parse(await readFile(reportFile, 'utf8'));
  return { code, report, printed: out.join('') + JSON.stringify(report) };
}

/** Scenario name to pass or fail. */
const outcomes = (report: { sets: { failures: { scenario: string }[] }[] }) => {
  const failed = new Set(report.sets.flatMap((s) => s.failures.map((f) => f.scenario)));
  return Object.fromEntries(
    ['aws-orders-pass', 'aws-orders-wrong'].map((n) => [n, failed.has(n) ? 'fail' : 'pass']),
  );
};

describe('WP-608d aws target against the local API stand-in', () => {
  it('WP-608d AC1 AC2 holdout format "Running" fixture scenarios give the same results with --target aws as with --target local; each aws scenario gets its own tenant and key', async () => {
    const root = await fixtureSet();
    const worker = localWorkerStarter({ env, db: app.db, log: silent, runtime });

    const local = await run(
      root,
      [],
      createLocalTarget({ apiUrl, db: app.db, startWorker: worker }),
    );

    const invoked: string[] = [];
    const keys: string[] = [];
    const tenants: string[] = [];
    // The migrate function's create-tenant, standing in: the same repository function, as owner.
    const standIn: LambdaInvoke = async ({ functionName, payload }) => {
      invoked.push(functionName);
      const { command, ...input } = JSON.parse(payload);
      expect(command).toBe('create-tenant');
      const result = await createTenantWithAdmin(owner.db, input, { clock: new SystemClock() });
      tenants.push(result.tenantId);
      if (result.apiKey !== undefined) keys.push(result.apiKey);
      return { payload: JSON.stringify({ command, ...result }) };
    };
    const configFile = join(await tempRoot(), 'stand-in.json');
    const config = {
      apiUrl,
      migrate: { functionName: 'spur-staging-migrate', region: 'eu-west-1' },
      runnerEmail: RUNNER_EMAIL,
      twins: { sftp: {} },
    };
    await writeFile(configFile, JSON.stringify(config));
    const aws = await run(
      root,
      ['--target', 'aws', '--target-config', configFile],
      createAwsTarget({
        config: parseTargetConfig(JSON.stringify(config)),
        invoke: standIn,
        // What staging's worker does for every tenant: the stand-in serves each new one.
        serveTenant: worker,
      }),
    );

    // Symptoms carry no payload (section 17), so they can explain a failure here.
    const symptoms = (r: typeof local) => JSON.stringify(r.report.sets[0].failures);
    expect(outcomes(local.report), symptoms(local)).toEqual({
      'aws-orders-pass': 'pass',
      'aws-orders-wrong': 'fail',
    });
    expect(outcomes(aws.report), symptoms(aws)).toEqual(outcomes(local.report));
    expect(aws.code).toBe(local.code);
    expect(local.report.target).toBe('local');
    expect(aws.report.target).toBe('aws');
    expect(aws.report.sets[0].failures[0].symptoms).toEqual(
      local.report.sets[0].failures[0].symptoms,
    );
    // AC2: one create-tenant per scenario, each a new tenant with its own key, never printed.
    expect(invoked).toEqual(['spur-staging-migrate', 'spur-staging-migrate']);
    expect(new Set(tenants).size).toBe(2);
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) expect(aws.printed).not.toContain(key);
    expect(aws.printed).not.toContain('spur_');
  });
});
