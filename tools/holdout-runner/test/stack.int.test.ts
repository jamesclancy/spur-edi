import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAwsS3ClientFactory } from '@spur/adapters-aws';
import { startLocalServer } from '@spur/api/src/node-adapter.ts';
import { buildApi } from '@spur/api/src/wiring.ts';
import {
  createDbClient,
  type DbClient,
  DEMO_IDS,
  generateApiKeyFor,
  hashApiKey,
  SEED_IDS,
  seed,
  seedDemoRoute,
  withTenant,
} from '@spur/db';
import { apiKey } from '@spur/db/schema';
import type { LogSink } from '@spur/engine';
import { buildLocalRuntime, demoRouteInput, type LocalRuntime } from '@spur/worker/local';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { composeS3 } from '../../../packages/adapters-aws/test/global-setup.ts';
import type {} from '../../../packages/channels/test/ftp-global-setup.ts';
import type {} from '../../../packages/db/test/global-setup.ts';
import { migratedDatabase, type TestDatabase } from '../../../packages/db/test/helpers.ts';
import { main } from '../src/cli.ts';
import { createLocalTarget } from '../src/local/target.ts';
import { localTwinDrivers } from '../src/local/twins/index.ts';
import { localWorkerStarter } from '../src/local/worker.ts';
import type { Target } from '../src/target.ts';
import { tempRoot } from './helpers.ts';

// WP-314 AC1, AC4 to AC6: the synthetic set of test/fixtures/synthetic (the dev seed's demo route:
// the sample grammars and the section 10 mapping, exported as a WP-522 bundle) run by the CLI
// against the local stack: the API on a random port and the WP-310 worker, both in this process
// on one memory adapter set (`pnpm dev:lite`), with PostgreSQL from Testcontainers.

const silent: LogSink = { info() {}, warn() {}, error() {} };

/**
 * A log sink that keeps each line's event name and its codes and counts only (never a string
 * field outside SAFE_FIELDS, so no path, host or payload), shown when a test fails.
 */
const SAFE_FIELDS = new Set(['errorCode', 'reason', 'code', 'status', 'failure', 'channelType']);
function recordingLog(): LogSink & { lines: string[] } {
  const lines: string[] = [];
  const keep = (value: unknown): unknown => {
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.entries(value).flatMap(([k, v]) => {
          if (typeof v === 'string') return SAFE_FIELDS.has(k) ? [[k, v]] : [];
          const kept = keep(v);
          return kept === undefined ? [] : [[k, kept]];
        }),
      );
    }
    return undefined;
  };
  const record = (level: string) => (message: string, data?: Record<string, unknown>) => {
    lines.push(`${level} ${message} ${JSON.stringify(keep(data ?? {}))}`);
  };
  return { lines, info: record('info'), warn: record('warn'), error: record('error') };
}
const FIXTURES = new URL('./fixtures/synthetic/', import.meta.url);
const FIXTURES_2 = new URL('./fixtures/synthetic-2/', import.meta.url);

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

/** Exports acme's configuration (the demo route) through the API, as an admin would. */
async function exportDemoBundle(): Promise<Uint8Array> {
  const data = await asAcme<{ exportConfig: { bundle: { id: string } } }>(
    'mutation { exportConfig(scope: { all: true }) { bundle { id } errors { code } } }',
  );
  const id = data.exportConfig.bundle.id;
  const stream = await runtime.adapters.blobs.get(`t/${SEED_IDS.tenants.acme}/bundles/${id}.zip`);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

beforeAll(async () => {
  database = await migratedDatabase();
  owner = createDbClient(pgConfig(database.owner));
  app = createDbClient(pgConfig(database.app));
  await seed(owner.db);
  demoRoot = await mkdtemp(join(tmpdir(), 'spur-holdout-demo-'));
  // The demo route's localdir folders are the twins the bundle carries.
  await seedDemoRoute(app.db, await demoRouteInput(demoRoot));

  const blobs = await startBlobServer();
  blobServer = blobs.server;
  env = {
    SPUR_RUNTIME: 'memory',
    SPUR_DATABASE_URL: url(database.app),
    SPUR_BLOB_DIR: join(demoRoot, 'blobs'),
    SPUR_PRESIGN_BASE_URL: blobs.base,
    SPUR_WATCH_STABLE_MS: '50',
    SPUR_WATCH_RESCAN_MS: '200',
    SPUR_QUEUE_POLL_MS: '5',
    SPUR_QUEUE_VISIBILITY_SECONDS: '1',
  };
  runtime = await buildLocalRuntime('memory', env, { logger: silent });
  api = buildApi({ ...env, PORT: '0' }, silent, runtime.adapters);
  apiServer = await startLocalServer({ graphql: api.yoga, port: 0, host: '127.0.0.1' });
  apiUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}/graphql`;
});

afterAll(async () => {
  apiServer?.close();
  blobServer?.close();
  await api?.close();
  await runtime?.close();
  await owner?.close();
  await app?.close();
  if (demoRoot !== undefined) await rm(demoRoot, { recursive: true, force: true });
});

describe('WP-314 holdout runner on the local stack', () => {
  it('AC1 AC4 AC5 AC6 the synthetic set runs against the local stack and reports totals, rates and the G3 gate', async () => {
    const bundle = await exportDemoBundle();
    const root = await tempRoot();
    await cp(FIXTURES, root, { recursive: true });
    for (const name of ['orders-to-json', 'orders-artifacts', 'orders-never-sent']) {
      await writeFile(join(root, 'sets', 'A', name, 'bundle.zip'), bundle);
    }

    // Records what the runner does, per tenant, around the real local target.
    const events: string[] = [];
    const local = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: async (tenantId) => {
        events.push(`worker ${tenantId}`);
        return localWorkerStarter({ env, db: app.db, log: silent, runtime })(tenantId);
      },
    });
    const target: Target = {
      async open(setup) {
        const session = await local.open(setup);
        events.push(`open ${setup.name} ${session.tenantId}`);
        return {
          ...session,
          outboundChannels: session.outboundChannels,
          tenantId: session.tenantId,
          drop: async (channel, name, bytes) => {
            events.push(`drop ${session.tenantId} ${channel}`);
            await session.drop(channel, name, bytes);
          },
        };
      },
      close: () => local.close(),
    };

    const out: string[] = [];
    const reportFile = join(await tempRoot(), 'report.json');
    const code = await main(['run', '--scenarios', root, '--set', 'A', '--report', reportFile], {
      env: {},
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      target: async () => target,
    });
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    expect(report.sets[0]).toMatchObject({
      set: 'A',
      gate: 'G3',
      total: 3,
      passed: 2,
      failed: 1,
      critical: { total: 2, passed: 2 },
      passRate: 66.7,
      criticalPassRate: 100,
      meetsGate: false,
      failures: [
        {
          scenario: 'orders-never-sent',
          symptoms: ['expected outbound file 1 on channel demo-out not found within 5 s'],
        },
      ],
    });
    expect(code).toBe(1);
    expect(out.join('')).toContain('gate G3 (100% critical, 95% overall): not met');

    // AC6: three tenants, none of them acme, each configured (worker started on the applied
    // snapshot) before its first drop.
    const opened = events.filter((e) => e.startsWith('open')).map((e) => e.split(' ')[2] ?? '');
    expect(new Set(opened).size).toBe(3);
    expect(opened).not.toContain(DEMO_IDS.tenant);
    for (const tenant of opened) {
      const mine = events.filter((e) => e.includes(tenant)).map((e) => e.split(' ')[0]);
      expect(mine).toEqual(['worker', 'open', 'drop']);
    }
  });

  it('WP-314f AC3 AC4 AC5 a format 2 scenario waits, captures, substitutes and settles on localdir twins', async () => {
    const bundle = await exportDemoBundle();
    const root = await tempRoot();
    await cp(FIXTURES_2, root, { recursive: true });
    await writeFile(join(root, 'sets', 'A', 'orders-steps', 'bundle.zip'), bundle);
    const target = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: localWorkerStarter({ env, db: app.db, log: silent, runtime }),
    });
    const out: string[] = [];
    const reportFile = join(await tempRoot(), 'report.json');
    const code = await main(['run', '--scenarios', root, '--set', 'A', '--report', reportFile], {
      env: {},
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      target: async () => target,
    });
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    expect(report.sets[0]).toMatchObject({ total: 1, passed: 1, failures: [] });
    expect(code).toBe(0);
    // The captured order number is never printed.
    expect(out.join('')).not.toContain('PO-DEMO-1');
  });
});

// WP-314b AC1 and AC2: the demo route's channels moved onto the compose SFTP and FTP twins (the
// SFTP twin per file on a random port, the FTP twin once per run by the channels package's global
// setup), each inbound channel polled on its own cron schedule, run as set B of synthetic
// scenarios by the CLI. The runner drops on and reads from the twins through its drivers.

const SFTP_USER = 'spur';
const SFTP_PASSWORD = 'int-test-sftp-password';

/** The atmoz/sftp image pinned in docker/compose.yaml. */
function composeSftpImage(): string {
  const compose = readFileSync(new URL('../../../docker/compose.yaml', import.meta.url), 'utf8');
  const image = /^ {2}sftp:\n {4}image: (\S+)$/m.exec(compose)?.[1];
  if (image === undefined) throw new Error('docker/compose.yaml has no sftp image');
  return image;
}

/** Moves acme's demo channels onto a twin: the inbound one polled every second. */
async function moveDemoChannels(
  type: string,
  connection: Record<string, unknown>,
  paths: { in: string; out: string },
): Promise<void> {
  const upsert = `mutation HoldoutTwin($input: ChannelInput!) {
    upsertChannel(input: $input) { channel { id } errors { code field } }
  }`;
  for (const [id, code, direction, settings] of [
    [
      DEMO_IDS.channels.in,
      'demo-in',
      'IN',
      { ...connection, inboundPath: paths.in, minAgeSeconds: 0, postAction: 'delete' },
    ],
    [DEMO_IDS.channels.out, 'demo-out', 'OUT', { ...connection, outboundPath: paths.out }],
  ] as const) {
    const data = await asAcme<{ upsertChannel: { errors: unknown[] } }>(upsert, {
      input: {
        id,
        code,
        name: code,
        direction,
        type,
        settings,
        // node-cron's optional seconds field: a poll every second (Q-336: the bundle's schedule).
        ...(direction === 'IN' ? { scheduleCron: '* * * * * *' } : {}),
      },
    });
    expect(data.upsertChannel.errors).toEqual([]);
  }
}

describe('WP-314b holdout runner on the sftp, ftp and ftps twins', () => {
  let sftp: StartedTestContainer;
  let sftpHostKeys: string[];

  beforeAll(async () => {
    sftp = await new GenericContainer(composeSftpImage())
      .withCommand([`${SFTP_USER}:${SFTP_PASSWORD}:1001::upload`])
      .withExposedPorts(22)
      .withWaitStrategy(Wait.forLogMessage(/Server listening on/))
      .start();
    const prints = await sftp.exec([
      'sh',
      '-c',
      'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done',
    ]);
    sftpHostKeys = [...prints.output.matchAll(/SHA256:[A-Za-z0-9+/]{43}/g)].map((m) => m[0]);
  });

  afterAll(async () => {
    await sftp?.stop();
  });

  it('REQ-CH-002 AC1 AC2 synthetic sftp, ftp and explicit ftps scenarios pass: each drop is polled on its schedule and the outbound file is found and compared', async () => {
    const ftp = inject('ftpTwin');
    const root = await tempRoot();
    await cp(FIXTURES, root, { recursive: true });
    const twins: [string, string, Record<string, unknown>, string][] = [
      [
        'orders-sftp',
        'sftp',
        {
          host: sftp.getHost(),
          port: sftp.getMappedPort(22),
          username: SFTP_USER,
          hostKeys: sftpHostKeys,
        },
        SFTP_PASSWORD,
      ],
      [
        'orders-ftp',
        'ftp',
        { host: ftp.host, port: ftp.port, username: ftp.username },
        ftp.password,
      ],
      [
        'orders-ftps',
        'ftps',
        {
          host: ftp.host,
          port: ftp.port,
          username: ftp.username,
          tlsMode: 'explicit',
          caCertificate: ftp.certificatePem,
        },
        ftp.password,
      ],
    ];
    for (const [name, type, connection, password] of twins) {
      const base = type === 'sftp' ? '/upload' : `/${name}`;
      await moveDemoChannels(type, connection, { in: `${base}/in`, out: `${base}/out` });
      const folder = join(root, 'sets', 'B', name);
      await writeFile(join(folder, 'bundle.zip'), await exportDemoBundle());
      const manifestFile = join(folder, 'scenario.json');
      const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
      for (const secret of Object.values(manifest.secrets) as { password: string }[]) {
        secret.password = password;
      }
      await writeFile(manifestFile, JSON.stringify(manifest));
    }

    const log = recordingLog();
    const target = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: localWorkerStarter({ env, db: app.db, log, runtime }),
    });
    const out: string[] = [];
    const reportFile = join(await tempRoot(), 'report.json');
    const code = await main(['run', '--scenarios', root, '--set', 'B', '--report', reportFile], {
      env: {},
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      target: async () => target,
    });
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    if (report.sets[0]?.passed !== 3) {
      // Diagnostics for a failure on another machine: the worker's events, codes and counts only.
      console.error(`worker log (${log.lines.length} lines):\n${log.lines.join('\n')}`);
    }
    expect(report.sets[0]).toMatchObject({ set: 'B', total: 3, passed: 3, failures: [] });
    expect(code).toBe(0);
    // AC7: nothing of the twins' hosts, paths or secrets reaches the output.
    const printed = out.join('') + JSON.stringify(report);
    for (const leak of [SFTP_PASSWORD, ftp.password, '/upload', 'orders-ftps/in']) {
      expect(printed).not.toContain(leak);
    }
  });
});

// WP-314c AC1 and AC2: the `s3` twin on the local S3 server pinned in docker/compose.yaml (per file,
// on a random port) and the `as2` twin on a temporary AS2 stub root, run as set C by the CLI.

/** Placeholders for a throwaway container, not secrets. */
const S3_CREDENTIALS = { accessKeyId: 'holdoutaccesskey', secretAccessKey: 'holdout-secret-key-1' };

/** Creates a bucket with one SigV4-signed PUT: the runner has no AWS SDK (AGENTS.md, AC5). */
async function createBucket(endpoint: string, bucket: string): Promise<void> {
  const url = new URL(`/${bucket}`, endpoint);
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  const hmac = (key: string | Buffer, text: string) =>
    createHmac('sha256', key).update(text).digest();
  const amzDate = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const payload = sha256('');
  const signed = 'host;x-amz-content-sha256;x-amz-date';
  const canonical = [
    'PUT',
    url.pathname,
    '',
    `host:${url.host}\nx-amz-content-sha256:${payload}\nx-amz-date:${amzDate}\n`,
    signed,
    payload,
  ].join('\n');
  const scope = `${day}/us-east-1/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  let key = hmac(`AWS4${S3_CREDENTIALS.secretAccessKey}`, day);
  for (const part of ['us-east-1', 's3', 'aws4_request']) key = hmac(key, part);
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  const response = await fetch(url, {
    method: 'PUT',
    headers: {
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payload,
      authorization: `AWS4-HMAC-SHA256 Credential=${S3_CREDENTIALS.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
    },
  });
  if (!response.ok) throw new Error(`creating bucket failed: HTTP ${response.status}`);
}

/** Upserts one of acme's channels and returns its id. */
async function upsertAcmeChannel(input: Record<string, unknown>): Promise<string> {
  const data = await asAcme<{
    upsertChannel: { channel: { id: string } | null; errors: unknown[] };
  }>(
    `mutation HoldoutTwin($input: ChannelInput!) {
      upsertChannel(input: $input) { channel { id } errors { code field } }
    }`,
    { input },
  );
  expect(data.upsertChannel.errors).toEqual([]);
  return data.upsertChannel.channel?.id ?? '';
}

/** Exports part of acme's configuration through the API. */
async function exportAcmeBundle(scope: Record<string, unknown>): Promise<Uint8Array> {
  const data = await asAcme<{ exportConfig: { bundle: { id: string } | null; errors: unknown[] } }>(
    'mutation HoldoutExport($scope: ConfigScopeInput!) { exportConfig(scope: $scope) { bundle { id } errors { code } } }',
    { scope },
  );
  expect(data.exportConfig.errors).toEqual([]);
  const id = data.exportConfig.bundle?.id;
  const stream = await runtime.adapters.blobs.get(`t/${SEED_IDS.tenants.acme}/bundles/${id}.zip`);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** Runs set C of `root` with the CLI against `target`; prints the worker log when it fails. */
async function runSetC(
  root: string,
  target: Target,
  log: ReturnType<typeof recordingLog>,
): Promise<{ code: number; report: { sets: Record<string, unknown>[] }; printed: string }> {
  const out: string[] = [];
  const reportFile = join(await tempRoot(), 'report.json');
  const code = await main(['run', '--scenarios', root, '--set', 'C', '--report', reportFile], {
    env: {},
    out: (t) => out.push(t),
    err: (t) => out.push(t),
    target: async () => target,
  });
  const report = JSON.parse(await readFile(reportFile, 'utf8'));
  if (report.sets[0]?.passed !== report.sets[0]?.total) {
    console.error(`report: ${JSON.stringify(report.sets[0]?.failures)}`);
    console.error(`worker log (${log.lines.length} lines):\n${log.lines.join('\n')}`);
  }
  return { code, report, printed: out.join('') + JSON.stringify(report) };
}

describe('WP-314c holdout runner on the s3 and as2 twins', () => {
  let s3: StartedTestContainer;
  let s3Endpoint: string;

  beforeAll(async () => {
    const { image, command } = composeS3();
    s3 = await new GenericContainer(image)
      .withEnvironment({
        ROOT_ACCESS_KEY_ID: S3_CREDENTIALS.accessKeyId,
        ROOT_SECRET_ACCESS_KEY: S3_CREDENTIALS.secretAccessKey,
        VGW_REGION: 'us-east-1',
        VGW_PORT: ':7070',
        VGW_HEALTH: '/health',
        VGW_QUIET: 'true',
      })
      .withCommand(command)
      .withTmpFs({ '/data': 'rw' })
      .withExposedPorts(7070)
      .withWaitStrategy(Wait.forHttp('/health', 7070).forStatusCode(200))
      .start();
    s3Endpoint = `http://${s3.getHost()}:${s3.getMappedPort(7070)}`;
  });

  afterAll(async () => {
    await s3?.stop();
  });

  it('REQ-CH-002 AC1 a synthetic scenario with an s3 inbound channel on a cron schedule and an s3 outbound channel passes on the local S3 server', async () => {
    const payloads = 'spur-holdout-payloads';
    const partner = 'holdout-partner';
    await createBucket(s3Endpoint, payloads);
    await createBucket(s3Endpoint, partner);
    const connection = { bucket: partner, endpoint: s3Endpoint, forcePathStyle: true };
    await upsertAcmeChannel({
      id: DEMO_IDS.channels.in,
      code: 'demo-in',
      name: 'demo-in',
      direction: 'IN',
      type: 's3',
      settings: { ...connection, prefix: 'in/', minAgeSeconds: 0, postAction: 'delete' },
      // node-cron's optional seconds field: a poll every second (Q-336: the bundle's schedule).
      scheduleCron: '* * * * * *',
    });
    await upsertAcmeChannel({
      id: DEMO_IDS.channels.out,
      code: 'demo-out',
      name: 'demo-out',
      direction: 'OUT',
      type: 's3',
      settings: { ...connection, keyPrefix: 'out/' },
    });

    const root = await tempRoot();
    await cp(FIXTURES, root, { recursive: true });
    await rm(join(root, 'sets', 'C', 'bigbox-as2'), { recursive: true });
    const folder = join(root, 'sets', 'C', 'orders-s3');
    await writeFile(join(folder, 'bundle.zip'), await exportDemoBundle());
    const manifestFile = join(folder, 'scenario.json');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    // The worker's channels sign with the scenario's secrets; the twin uses the stack's own.
    for (const code of Object.keys(manifest.secrets)) manifest.secrets[code] = S3_CREDENTIALS;
    await writeFile(manifestFile, JSON.stringify(manifest));

    // The stack's S3 environment, for the worker's s3 inbox and for the runner's twin.
    const stackEnv = {
      SPUR_S3_ENDPOINT: s3Endpoint,
      SPUR_S3_BUCKET: payloads,
      SPUR_AWS_ACCESS_KEY_ID: S3_CREDENTIALS.accessKeyId,
      SPUR_AWS_SECRET_ACCESS_KEY: S3_CREDENTIALS.secretAccessKey,
    };
    const clientFactory = createAwsS3ClientFactory({ maxAttempts: 1 });
    const log = recordingLog();
    const target = createLocalTarget({
      apiUrl,
      db: app.db,
      // `s3` is registered under SPUR_RUNTIME=local only: the memory adapter set stands in for
      // the rest of the compose stack.
      startWorker: localWorkerStarter({
        env: { ...env, ...stackEnv },
        db: app.db,
        log,
        runtime: { ...runtime, runtime: 'local' },
      }),
      twins: localTwinDrivers({
        s3: {
          clientFactory,
          stack: {
            region: 'us-east-1',
            endpoint: s3Endpoint,
            forcePathStyle: true,
            credentials: S3_CREDENTIALS,
          },
        },
      }),
    });
    try {
      const { code, report, printed } = await runSetC(root, target, log);
      expect(report.sets[0]).toMatchObject({ set: 'C', total: 1, passed: 1, failures: [] });
      expect(code).toBe(0);
      for (const leak of [S3_CREDENTIALS.secretAccessKey, partner, s3Endpoint]) {
        expect(printed).not.toContain(leak);
      }
    } finally {
      clientFactory.destroy();
    }
  });

  it('REQ-CH-010 REQ-ACK-005 AC2 an X12 file dropped into an as2 inbound channel is found on the as2 outbound channel, and its outbound file artifact is sent', async () => {
    const stubRoot = await tempRoot();
    // The fictional X12 sample, translated to the XML sample order by the WP-207 sample mapping,
    // on a route between two `as2` channels on the stub (the BigBox persona's path, section 17).
    const { parseGrammar } = await import('@spur/grammar');
    const grammarIds: string[] = [];
    for (const [editype, path] of [
      ['X12', 'x12/ZZ_DEMO_ORDER.sample.yaml'],
      ['XML', 'xml/acme_order_v1.sample.yaml'],
    ] as const) {
      const text = await readFile(
        new URL(import.meta.resolve(`@spur/grammar-packs/samples/${path}`)),
        'utf8',
      );
      const body = parseGrammar(text, 'yaml');
      const saved = await asAcme<{
        saveGrammarDraft: { grammar: { id: string } | null; errors: unknown[] };
      }>(
        `mutation HoldoutGrammar($input: GrammarInput!) {
          saveGrammarDraft(input: $input) { grammar { id } errors { code field } }
        }`,
        { input: { editype, messageType: body.messageType, body } },
      );
      expect(saved.saveGrammarDraft.errors).toEqual([]);
      const id = saved.saveGrammarDraft.grammar?.id ?? '';
      const published = await asAcme<{ publishGrammar: { errors: unknown[] } }>(
        'mutation HoldoutPublish($id: ID!) { publishGrammar(id: $id) { errors { code field } } }',
        { id },
      );
      expect(published.publishGrammar.errors).toEqual([]);
      grammarIds.push(id);
    }
    const source = await readFile(
      new URL(
        '../../../packages/test-fixtures/mappings/samples/x12-demo-to-xml/mapping.ts',
        import.meta.url,
      ),
      'utf8',
    );
    const draft = await asAcme<{
      saveMappingDraft: { mapping: { id: string } | null; errors: unknown[] };
    }>(
      `mutation HoldoutMapping($input: MappingDraftInput!) {
        saveMappingDraft(input: $input) { mapping { id } errors { code field } }
      }`,
      {
        input: {
          code: 'BIGBOX-XML',
          name: 'BigBox demo order to XML',
          fromEditype: 'X12',
          fromMessageType: 'ZZ_DEMO_ORDER',
          toEditype: 'XML',
          toMessageType: 'acme_order_v1',
          source,
        },
      },
    );
    expect(draft.saveMappingDraft.errors).toEqual([]);
    const mappingId = draft.saveMappingDraft.mapping?.id ?? '';
    const publishedMapping = await asAcme<{ publishMapping: { errors: unknown[] } }>(
      `mutation HoldoutPublishMapping($id: ID!) {
        publishMapping(mappingId: $id, overrideReason: "holdout runner test") { errors { code field } }
      }`,
      { id: mappingId },
    );
    expect(publishedMapping.publishMapping.errors).toEqual([]);
    const rule = await asAcme<{
      upsertTranslationRule: { translationRule: { id: string } | null; errors: unknown[] };
    }>(
      `mutation HoldoutRule($input: TranslationRuleInput!) {
        upsertTranslationRule(input: $input) { translationRule { id } errors { code field } }
      }`,
      { input: { fromEditype: 'X12', fromMessageType: 'ZZ_DEMO_ORDER', mappingId } },
    );
    expect(rule.upsertTranslationRule.errors).toEqual([]);
    const profiles = {
      localProfileId: 'p-0123456789abcdef0',
      partnerProfileId: 'p-0123456789abcdef1',
    };
    const connectorId = 'c-0123456789abcdef0';
    const inId = await upsertAcmeChannel({
      code: 'bigbox-in',
      name: 'bigbox-in',
      direction: 'IN',
      type: 'as2',
      settings: {
        agreementId: 'a-0123456789abcdef0',
        serverId: 's-0123456789abcdef0',
        ...profiles,
        minAgeSeconds: 0,
        postAction: 'delete',
      },
    });
    const outId = await upsertAcmeChannel({
      code: 'bigbox-out',
      name: 'bigbox-out',
      direction: 'OUT',
      type: 'as2',
      settings: { connectorId, ...profiles },
    });
    const route = await asAcme<{
      upsertRoute: { route: { id: string } | null; errors: unknown[] };
    }>(
      `mutation HoldoutRoute($input: RouteInput!) {
        upsertRoute(input: $input) { route { id } errors { code field message } }
      }`,
      {
        input: {
          code: 'BIGBOX-AS2',
          name: 'BigBox through the AS2 stub, demo order to XML',
          mode: 'TRANSLATE',
          inbound: [{ channelId: inId, editype: 'X12', unknownPartnerPolicy: 'ACCEPT', seq: 1 }],
          outbound: [{ channelId: outId, mergePolicy: { kind: 'none' }, seq: 1 }],
        },
      },
    );
    expect(route.upsertRoute.errors).toEqual([]);

    const root = await tempRoot();
    await cp(FIXTURES, root, { recursive: true });
    await rm(join(root, 'sets', 'C', 'orders-s3'), { recursive: true });
    await writeFile(
      join(root, 'sets', 'C', 'bigbox-as2', 'bundle.zip'),
      await exportAcmeBundle({
        routeIds: [route.upsertRoute.route?.id],
        // The sample's ISA names acme's seeded X12 identifiers of BigBox and of itself.
        partnerIds: [SEED_IDS.partners.acme.bigbox, SEED_IDS.partners.acme.self],
        channelIds: [inId, outId],
        grammarIds,
        mappingIds: [mappingId],
        ruleIds: [rule.upsertTranslationRule.translationRule?.id],
      }),
    );

    const log = recordingLog();
    const target = createLocalTarget({
      apiUrl,
      db: app.db,
      // The runner's SPUR_AS2_STUB_DIR, passed on to the per-scenario worker.
      startWorker: localWorkerStarter({
        env: { ...env, SPUR_AS2_STUB_DIR: stubRoot },
        db: app.db,
        log,
        runtime,
      }),
      twins: localTwinDrivers({ as2: { stubRoot } }),
    });
    const { code, report } = await runSetC(root, target, log);
    expect(report.sets[0]).toMatchObject({ set: 'C', total: 1, passed: 1, failures: [] });
    expect(code).toBe(0);
    // The scenario's transfer and its tenant's inbox are removed at the end.
    expect(await readdir(join(stubRoot, 'outbox', connectorId))).toEqual([]);
    expect(await readdir(join(stubRoot, 'inbox'))).toEqual([]);
  });
});
