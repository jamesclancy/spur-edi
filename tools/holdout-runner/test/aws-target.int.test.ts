import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  bootstrapBucket,
  createAwsS3ClientFactory,
  createLocalS3Client,
  type LambdaInvoke,
  parseLocalStackEnv,
} from '@spur/adapters-aws';
import { SystemClock } from '@spur/adapters-local';
import { startLocalServer } from '@spur/api/node-adapter';
import { buildApi } from '@spur/api/wiring';
import { type S3ClientFactory, stubInboxFolder } from '@spur/channels';
import { MemoryS3Server } from '@spur/channels/testing';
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
import { apiKey, appUser, channel } from '@spur/db/schema';
import type { LogSink } from '@spur/engine';
import { startSimulatorService } from '@spur/partner-simulator/src/service.ts';
import { WebhookInbox } from '@spur/partner-simulator/src/webhook.ts';
import { buildLocalRuntime, demoRouteInput, type LocalRuntime } from '@spur/worker/local';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type {} from '../../../packages/channels/test/ftp-global-setup.ts';
import { GREENMAIL_STARTUP_OPT } from '../../../packages/channels/test/greenmail-twin.ts';
import type {} from '../../../packages/db/test/global-setup.ts';
import { migratedDatabase, type TestDatabase } from '../../../packages/db/test/helpers.ts';
import { parseTargetConfig } from '../src/aws/config.ts';
import { createAwsTarget } from '../src/aws/target.ts';
import { closeOnInterrupt, main } from '../src/cli.ts';
import { ROUTE_IDS } from '../src/documents.ts';
import { folderArchiveStore } from '../src/local/archives.ts';
import { createLocalTarget } from '../src/local/target.ts';
import { localTwinValues } from '../src/local/twin-defaults.ts';
import { httpTwinDrivers } from '../src/local/twins/http.ts';
import { defaultTwinDrivers, mailTwinDrivers } from '../src/local/twins/index.ts';
import { createMailboxDriver } from '../src/local/twins/mailbox.ts';
import { createS3Driver } from '../src/local/twins/s3.ts';
import { localWorkerStarter } from '../src/local/worker.ts';
import type { Target } from '../src/target.ts';
import { AS2, fakeTransfer } from './as2-stubs.ts';
import { waitUntil, within } from './bounded-wait.ts';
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
const SFTP_KEYS = new URL('../../../docker/sftp/dev-only-host-keys/', import.meta.url);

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
let sftpHostKeys: string[];

/** The atmoz/sftp image pinned in docker/compose.yaml, with its host key fingerprints. */
async function startSftp(): Promise<{ container: StartedTestContainer; hostKeys: string[] }> {
  const compose = readFileSync(new URL('../../../docker/compose.yaml', import.meta.url), 'utf8');
  const image = /^ {2}sftp:\n {4}image: (\S+)$/m.exec(compose)?.[1];
  if (image === undefined) throw new Error('docker/compose.yaml has no sftp image');
  const container = await new GenericContainer(image)
    .withCommand([`${SFTP_USER}:${SFTP_PASSWORD}:1001::upload`])
    // WP-608f: the committed dev-only host keys, as docker/compose.yaml installs them (Q-886).
    .withCopyDirectoriesToContainer([
      { source: fileURLToPath(SFTP_KEYS), target: '/spur-host-keys' },
    ])
    .withCopyFilesToContainer([
      {
        source: fileURLToPath(new URL('../install-host-keys.sh', SFTP_KEYS)),
        target: '/etc/sftp.d/10-install-host-keys.sh',
        mode: 0o755,
      },
    ])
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
  sftpHostKeys = started.hostKeys;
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

// WP-608f AC1 and AC6 on the stand-in: one scenario binds sftp, ftp, ftps, smtp, imap and pop3
// channels through the CR-065 tokens only and runs unchanged on --target local (the compose
// values, Q-886) and --target aws (the target config, one env and one file password); every
// scenario tenant is closed down when its scenario ends, passed, failed or interrupted.

const MAIL_TLS = new URL('../../../docker/mail-tls/', import.meta.url);
const MAIL_CA = readFileSync(new URL('dev-only-ca.pem', MAIL_TLS), 'utf8');
const MAIL_USER = 'spur';
const MAIL_PASSWORD = 'int-test-mail-password';

function composeImage(service: string): string {
  const compose = readFileSync(new URL('../../../docker/compose.yaml', import.meta.url), 'utf8');
  const image = new RegExp(`^ {2}${service}:\\n {4}image: (\\S+)$`, 'm').exec(compose)?.[1];
  if (image === undefined) throw new Error(`docker/compose.yaml has no ${service} image`);
  return image;
}

describe('WP-608f twin tokens and tenant clean-up on the stand-in', () => {
  let mailpit: StartedTestContainer;
  let greenmail: StartedTestContainer;
  let twinBundle: Uint8Array;
  /** The same channels with a host and port no twin listens on: only the config's values work. */
  let placeholderBundle: Uint8Array;
  let secretDir: string;
  const tls = [{ source: fileURLToPath(MAIL_TLS), target: '/spur-mail-tls' }];
  const ftp = () => inject('ftpTwin');
  const mailpitApi = () => `http://${mailpit.getHost()}:${mailpit.getMappedPort(8025)}`;
  const imaps = () => `${greenmail.getHost()}:${greenmail.getMappedPort(3993)}`;

  beforeAll(async () => {
    [mailpit, greenmail] = await Promise.all([
      new GenericContainer(composeImage('mailpit'))
        .withEnvironment({
          MP_SMTP_AUTH_ACCEPT_ANY: 'true',
          MP_SMTP_TLS_CERT: '/spur-mail-tls/dev-only-server.pem',
          MP_SMTP_TLS_KEY: '/spur-mail-tls/dev-only-server-key.pem',
          MP_SMTP_REQUIRE_STARTTLS: 'true',
        })
        .withCopyDirectoriesToContainer(tls)
        .withExposedPorts(1025, 8025)
        .withWaitStrategy(Wait.forHttp('/readyz', 8025))
        .start(),
      new GenericContainer(composeImage('greenmail'))
        .withEnvironment({
          GREENMAIL_OPTS: [
            '-Dgreenmail.setup.test.imaps -Dgreenmail.setup.test.pop3s',
            '-Dgreenmail.hostname=0.0.0.0',
            GREENMAIL_STARTUP_OPT,
            '-Dgreenmail.tls.keystore.file=/spur-mail-tls/dev-only-server.p12',
            '-Dgreenmail.tls.keystore.password=dev-only-greenmail-keystore',
            `-Dgreenmail.users=${MAIL_USER}:${MAIL_PASSWORD}@spur.local`,
          ].join(' '),
        })
        .withCopyDirectoriesToContainer(tls)
        .withExposedPorts(3993, 3995)
        .withStartupTimeout(180_000)
        .start(),
    ]);
    const probe = createMailboxDriver({ greenmailImaps: imaps() });
    const box = { id: 'p', code: 'p', direction: 'in' as const, type: 'pop3' };
    for (let attempt = 0; ; attempt++) {
      try {
        await probe.prepare(
          { ...box, settings: { host: greenmail.getHost(), caCertificate: MAIL_CA } },
          { username: MAIL_USER, password: MAIL_PASSWORD },
        );
        break;
      } catch (error) {
        if (attempt >= 60) throw error;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    // acme's demo route on the SFTP twin, plus one channel of each other type, exported.
    const f = ftp();
    const mail = {
      host: greenmail.getHost(),
      security: 'tls',
      caCertificate: MAIL_CA,
      minAgeSeconds: 0,
    };
    const extra: [string, string, string, Record<string, unknown>][] = [
      [
        'ftp-in',
        'IN',
        'ftp',
        { host: f.host, port: f.port, username: f.username, inboundPath: '/b608f-ftp' },
      ],
      [
        'ftps-in',
        'IN',
        'ftps',
        {
          host: f.host,
          port: f.port,
          username: f.username,
          tlsMode: 'explicit',
          caCertificate: f.certificatePem,
          inboundPath: '/b608f-ftps',
        },
      ],
      ['imap-in', 'IN', 'imap', { ...mail, port: greenmail.getMappedPort(3993) }],
      ['pop3-in', 'IN', 'pop3', { ...mail, port: greenmail.getMappedPort(3995) }],
      [
        'smtp-out',
        'OUT',
        'smtp',
        {
          host: mailpit.getHost(),
          port: mailpit.getMappedPort(1025),
          security: 'starttls',
          caCertificate: MAIL_CA,
          from: 'edi@spur.example',
          to: ['b608f@partner.example'],
          subject: 'Spur {artifactId}',
        },
      ],
    ];
    for (const [code, direction, type, settings] of extra) {
      const data = await asAcme<{ upsertChannel: { errors: unknown[] } }>(
        'mutation ($input: ChannelInput!) { upsertChannel(input: $input) { errors { code field } } }',
        { input: { code, name: code, direction, type, settings } },
      );
      expect(data.upsertChannel.errors, code).toEqual([]);
    }
    twinBundle = await exported();
    // WP-608f review: the aws run gets a bundle whose host and port differ from the config's.
    const listed = await asAcme<{ channels: Record<string, unknown>[] }>(
      '{ channels { id code name direction type settings scheduleCron timezone filenameTemplate archive active } }',
    );
    const codes = ['demo-in', 'demo-out', ...extra.map(([code]) => code)];
    const originals = listed.channels.filter((c) => codes.includes(String(c.code)));
    expect(originals).toHaveLength(codes.length);
    const upsert = async (input: Record<string, unknown>) => {
      const answer = await asAcme<{ upsertChannel: { errors: unknown[] } }>(
        'mutation ($input: ChannelInput!) { upsertChannel(input: $input) { errors { code field } } }',
        { input },
      );
      expect(answer.upsertChannel.errors, String(input.code)).toEqual([]);
    };
    for (const c of originals) {
      const settings = c.settings as Record<string, unknown>;
      await upsert({ ...c, settings: { ...settings, host: 'b608f-placeholder.invalid', port: 1 } });
    }
    placeholderBundle = await exported();
    for (const c of originals) await upsert(c);
    secretDir = await mkdtemp(join(tmpdir(), 'b608f-secrets-'));
  });

  /** acme's whole configuration as an exported bundle. */
  async function exported(): Promise<Uint8Array> {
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

  afterAll(async () => {
    await Promise.all([mailpit?.stop(), greenmail?.stop()]);
    if (secretDir !== undefined) await rm(secretDir, { recursive: true, force: true });
  });

  /** Two scenarios that bind every channel through tokens only: one passes, one cannot. */
  async function tokenSet(budget = 10, bundleBytes = twinBundle): Promise<string> {
    const fixture = JSON.parse(await readFile(new URL('scenario.json', FIXTURE), 'utf8'));
    const sftpBinding = {
      host: '{twin.host}',
      port: '{twin.port}',
      username: '{twin.user}',
      hostKeys: '{twin.hostKeys}',
    };
    const ftpBinding = { host: '{twin.host}', port: '{twin.port}', username: '{twin.user}' };
    const mailBinding = { host: '{twin.host}', port: '{twin.port}', caCertificate: '{twin.ca}' };
    const password = { password: '{twin.password}' };
    const root = await tempRoot();
    for (const name of ['twins-pass', 'twins-wrong']) {
      const folder = join(root, 'sets', 'D', name);
      await cp(FIXTURE, folder, { recursive: true });
      await writeFile(join(folder, 'bundle.zip'), bundleBytes);
      const outbound = fixture.expect.outbound[0];
      await writeFile(
        join(folder, 'scenario.json'),
        JSON.stringify({
          format: 2,
          set: 'D',
          tags: ['critical'],
          description: 'Every twin bound by token.',
          bundle: 'bundle.zip',
          secrets: {
            'demo-in': password,
            'demo-out': password,
            'ftp-in': password,
            'ftps-in': password,
            'imap-in': { username: '{twin.user}', ...password },
            'pop3-in': { username: '{twin.user}', ...password },
          },
          channels: {
            'demo-in': { settings: sftpBinding },
            'demo-out': { settings: sftpBinding },
            'ftp-in': { settings: ftpBinding },
            'ftps-in': { settings: { ...ftpBinding, caCertificate: '{twin.ca}' } },
            'imap-in': { settings: mailBinding },
            'pop3-in': { settings: mailBinding },
            'smtp-out': { settings: mailBinding },
          },
          steps: [{ do: 'drop', channel: 'demo-in', file: fixture.inbound[0].file }],
          expect:
            name === 'twins-pass'
              ? { outbound: [outbound] }
              : {
                  outbound: [{ ...outbound, name: 'never-*.json' }],
                  extraOutbound: [{ channel: 'demo-out', name: '*' }],
                },
          timeBudgetSeconds: name === 'twins-pass' ? fixture.timeBudgetSeconds : budget,
        }),
      );
    }
    return root;
  }

  /** The stand-in create-tenant, recording each tenant and its admin key. */
  function standIn(made: { tenantId: string; key: string }[]): LambdaInvoke {
    return async ({ payload }) => {
      const { command, ...input } = JSON.parse(payload);
      const result = await createTenantWithAdmin(owner.db, input, { clock: new SystemClock() });
      made.push({ tenantId: result.tenantId, key: result.apiKey ?? '' });
      return { payload: JSON.stringify({ command, ...result }) };
    };
  }

  async function awsConfig() {
    const f = ftp();
    const ftpPassword = join(secretDir, 'ftp-password');
    await writeFile(ftpPassword, `${f.password}\n`);
    const ftpEntry = {
      host: f.host,
      port: f.port,
      username: f.username,
      password: { file: ftpPassword },
    };
    const config = {
      apiUrl,
      migrate: { functionName: 'spur-staging-migrate', region: 'eu-west-1' },
      runnerEmail: RUNNER_EMAIL,
      twins: {
        sftp: {
          host: sftp.getHost(),
          port: sftp.getMappedPort(22),
          runnerHost: '127.0.0.1',
          username: SFTP_USER,
          password: { env: 'B608F_SFTP_PASSWORD' },
          hostKeys: sftpHostKeys,
        },
        ftp: ftpEntry,
        ftps: { ...ftpEntry, caCertificate: f.certificatePem },
        smtp: {
          apiUrl: mailpitApi(),
          host: mailpit.getHost(),
          port: mailpit.getMappedPort(1025),
          caCertificate: MAIL_CA,
        },
        mailbox: {
          imaps: imaps(),
          host: greenmail.getHost(),
          port: greenmail.getMappedPort(3993),
          pop3Port: greenmail.getMappedPort(3995),
          username: MAIL_USER,
          password: { env: 'B608F_MAIL_PASSWORD' },
          caCertificate: MAIL_CA,
        },
      },
    };
    const env = { B608F_SFTP_PASSWORD: SFTP_PASSWORD, B608F_MAIL_PASSWORD: MAIL_PASSWORD };
    const file = join(secretDir, 'target-config.json');
    await writeFile(file, JSON.stringify(config));
    const argv = ['--target', 'aws', '--target-config', file];
    return { config: parseTargetConfig(JSON.stringify(config)), env, argv };
  }

  /** Every channel of the tenant inactive, and each key refused as unauthenticated. */
  async function closedDown(tenantId: string, keys: string[]) {
    const rows = await withTenant(owner.db, tenantId, (tx) =>
      tx.select({ active: channel.active }).from(channel),
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => !r.active)).toBe(true);
    for (const key of keys) {
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ query: '{ channels { id } }' }),
      });
      const body = (await response.json()) as {
        data?: unknown;
        errors?: { extensions?: { code?: string } }[];
      };
      expect(body.errors?.[0]?.extensions?.code).toBe('UNAUTHENTICATED');
    }
  }

  it('WP-608f AC1 AC6 CR-065 section 1 Q-886 REQ-SEC-005 a scenario binding six twin types by token only passes on --target local and --target aws; each aws tenant is closed down after a pass and a failure', async () => {
    const root = await tokenSet();
    const worker = localWorkerStarter({ env, db: app.db, log: silent, runtime });
    const f = ftp();
    const caFile = join(secretDir, 'ftps-ca.pem');
    await writeFile(caFile, f.certificatePem);
    const twins = {
      ...defaultTwinDrivers,
      ...mailTwinDrivers({ smtp: { apiUrl: mailpitApi() }, mailbox: { greenmailImaps: imaps() } }),
    };
    const local = await run(
      root,
      [],
      createLocalTarget({
        apiUrl,
        db: app.db,
        startWorker: worker,
        twins,
        twinValues: localTwinValues({
          SPUR_SFTP_PASSWORD: SFTP_PASSWORD,
          SPUR_FTP_USER: f.username,
          SPUR_FTP_PASSWORD: f.password,
          SPUR_GREENMAIL_PASSWORD: MAIL_PASSWORD,
          SPUR_HOLDOUT_FTPS_CA_FILE: caFile,
        }),
      }),
    );
    const made: { tenantId: string; key: string }[] = [];
    const { config, env: secrets, argv } = await awsConfig();
    const aws = await run(
      await tokenSet(10, placeholderBundle),
      argv,
      createAwsTarget({ config, env: secrets, invoke: standIn(made), serveTenant: worker }),
    );
    const outcome = (r: typeof local) =>
      JSON.stringify(
        r.report.sets[0].failures.map((x: { scenario: string; symptoms: string[] }) => [
          x.scenario,
          x.symptoms,
        ]),
      );
    for (const r of [local, aws]) {
      expect(r.report.sets[0], outcome(r)).toMatchObject({ total: 2, passed: 1 });
      expect(r.report.sets[0].failures[0].scenario).toBe('twins-wrong');
      for (const value of [SFTP_PASSWORD, MAIL_PASSWORD, f.password, ...made.map((m) => m.key)]) {
        expect(r.printed).not.toContain(value);
      }
    }
    expect(aws.report.cleanup).toBeUndefined();
    expect(made).toHaveLength(2);
    for (const { tenantId, key } of made) await closedDown(tenantId, [key]);
  });

  it('WP-608f AC6 REQ-SEC-005 a scenario interrupted with Ctrl-C has its channels deactivated and its admin and role keys revoked', async () => {
    const root = await tokenSet(120, placeholderBundle);
    await rm(join(root, 'sets', 'D', 'twins-pass'), { recursive: true });
    const worker = localWorkerStarter({ env, db: app.db, log: silent, runtime });
    const made: { tenantId: string; key: string }[] = [];
    const { config, env: secrets, argv } = await awsConfig();
    // The role key's secret, read from the createApiKey answer so the test can call with it.
    const roleKeys: string[] = [];
    const recording: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      const answer = (await response
        .clone()
        .json()
        .catch(() => ({}))) as { data?: { createApiKey?: { secret?: string | null } } };
      const secret = answer.data?.createApiKey?.secret;
      if (typeof secret === 'string') roleKeys.push(secret);
      return response;
    };
    const target = createAwsTarget({
      config,
      env: secrets,
      invoke: standIn(made),
      serveTenant: worker,
      fetch: recording,
    });
    const ready: string[] = [];
    const wrapped: Target = {
      kind: 'aws',
      profile: target.profile,
      scrub: target.scrub,
      async open(setup) {
        const session = await target.open(setup);
        // A role key, as an operator action would make (CR-037 section 9); WP-608g: with one of
        // the runner's persisted action documents, as the aws target sends no other.
        const answer = await session.graphql?.('viewer', ROUTE_IDS, {});
        expect(answer?.errors).toEqual([]);
        ready.push(...(await keysOf(session.tenantId)));
        return session;
      },
      close: () => target.close(),
    };
    const listeners: (() => void)[] = [];
    const signals = { once: (_e: 'SIGINT', l: () => void) => listeners.push(l) };
    const exited = new Promise<number>((resolve) =>
      closeOnInterrupt(signals, () => wrapped.close(), resolve),
    );
    // Review of #384: kept as is, so a rejected run reaches the wait below with its own error.
    const running = run(root, argv, wrapped);
    running.catch(() => {});
    // WP-608i deliverable 7: a setup that fails before `open` returns fails here at once, with
    // the run's symptoms, instead of waiting for vitest's timeout.
    await waitUntil(
      'the scenario tenant and its role key',
      () => ready.length > 0,
      running,
      (r) => JSON.stringify(r.report.sets.flatMap((s: { failures: unknown[] }) => s.failures)),
      60_000,
    );
    listeners.shift()?.();
    // As the CLI does: `process.exit(130)` follows `target.close()` at once, so the tenant must be
    // closed down when `exited` resolves, while the scenario itself is still waiting on its budget.
    expect(await within('the interrupt', exited, 30_000)).toBe(130);
    expect(made).toHaveLength(1);
    expect(roleKeys).toHaveLength(1);
    await closedDown(made[0]?.tenantId ?? '', [made[0]?.key ?? '', ...roleKeys]);
    const revoked = await withTenant(owner.db, made[0]?.tenantId ?? '', (tx) =>
      tx.select({ revokedAt: apiKey.revokedAt }).from(apiKey),
    );
    expect(revoked.length).toBe(2);
    expect(revoked.every((k) => k.revokedAt !== null)).toBe(true);
    // Review of #384: the in-process run must also end after the interrupt. It usually ends within
    // seconds, when a read fails on the revoked key; under load it has been seen not to end at all
    // (a read in flight at the interrupt that never settles; see the PR's follow-ups), so the wait
    // is bounded and named instead of running into vitest's timeout.
    await within(
      'the run after the interrupt',
      running.catch(() => undefined),
      45_000,
    );
  });
});

/** The ids of a tenant's API keys (to count them; the keys themselves are never read). */
async function keysOf(tenantId: string): Promise<string[]> {
  return (
    await withTenant(owner.db, tenantId, (tx) => tx.select({ id: apiKey.id }).from(apiKey))
  ).map((k) => k.id);
}

// WP-608g on the stand-in (Q-690): status faults on the HTTP twin, operator actions, runs,
// channel health, archives and the `s3` twin on --target aws, against a second instance of the
// stand-in API in production mode, which accepts the runner's persisted documents only
// (REQ-API-006). The HTTP twin is the partner simulator in this process, behind a recording proxy
// that counts the product's attempts; the `s3` twin is the compose S3 server, passed to the aws
// target as its client factory, and the archive "bucket" is the stand-in's own blob folder.

const TWIN_BUCKET = 'b608g-twin';
const ARCHIVE_BUCKET = 'b608g-payload';

describe('WP-608g status faults, actions and reads on the stand-in', () => {
  let simulator: { port: number; close(): Promise<void> };
  let proxy: Server;
  let proxyUrl: string;
  let prodApi: ReturnType<typeof buildApi>;
  let prodServer: Server;
  let prodUrl: string;
  let readsBundle: Uint8Array;
  /** `readsBundle` plus the unscheduled route `MANUAL-ORDERS` for `runRoute` (Q-923). */
  let actionsBundle: Uint8Array;
  /** The product's requests on capture paths, as the twin answered them. */
  const attempts: { path: string; status: number }[] = [];
  const s3Credentials = () => inject('s3Credentials');
  const s3Endpoint = () => inject('s3Endpoint');
  const realS3 = createAwsS3ClientFactory();
  /** The compose S3 server, whatever the config says: the stand-in of the operator's chain. */
  const localS3: S3ClientFactory = (c) =>
    realS3({ ...c, endpoint: s3Endpoint(), forcePathStyle: true, credentials: s3Credentials() });

  /** The aws target's S3 client: the archive bucket is the stand-in's blob folder. */
  const standInS3: S3ClientFactory = (c) => {
    const s3 = localS3(c);
    const folder = folderArchiveStore(join(demoRoot, 'blobs'));
    return {
      list: async (bucket, prefix, limit) =>
        bucket === ARCHIVE_BUCKET
          ? (await folder.list(prefix)).map((key) => ({ key, size: 0, lastModified: new Date() }))
          : s3.list(bucket, prefix, limit),
      get: async (bucket, key) =>
        bucket === ARCHIVE_BUCKET
          ? Readable.from([Buffer.from(await folder.read(key))])
          : s3.get(bucket, key),
      put: (...args) => s3.put(...args),
      copy: (...args) => s3.copy(...args),
      delete: (...args) => s3.delete(...args),
      head: (...args) => s3.head(...args),
      headBucket: (...args) => s3.headBucket(...args),
    };
  };

  beforeAll(async () => {
    simulator = await startSimulatorService({
      host: '127.0.0.1',
      port: 0,
      personas: [],
      webhooks: new WebhookInbox(),
      context: () => {
        throw new Error('no persona runs here');
      },
    });
    const sim = `http://127.0.0.1:${simulator.port}`;
    proxy = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const headers = Object.fromEntries(
          Object.entries(req.headers).filter(
            ([k, v]) => typeof v === 'string' && !['host', 'content-length'].includes(k),
          ),
        ) as Record<string, string>;
        const body = chunks.length === 0 ? undefined : Buffer.concat(chunks);
        fetch(`${sim}${req.url ?? '/'}`, { method: req.method ?? 'GET', headers, body })
          .then(async (answer) => {
            const path = new URL(req.url ?? '/', sim).pathname;
            if (path.startsWith('/capture/')) attempts.push({ path, status: answer.status });
            const bytes = Buffer.from(await answer.arrayBuffer());
            const type = answer.headers.get('content-type');
            res.writeHead(answer.status, type === null ? {} : { 'content-type': type }).end(bytes);
          })
          .catch(() => res.writeHead(502).end());
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    // REQ-API-006: the staging API as it runs, persisted documents only.
    prodApi = buildApi(
      { ...env, PORT: '0', SPUR_ENV: 'production', SPUR_PERSISTED_DOCUMENTS: MANIFEST },
      silent,
      runtime.adapters,
    );
    prodServer = await startLocalServer({ graphql: prodApi.yoga, port: 0, host: '127.0.0.1' });
    prodUrl = `http://127.0.0.1:${(prodServer.address() as AddressInfo).port}/graphql`;
    const s3 = createLocalS3Client(
      parseLocalStackEnv({
        SPUR_S3_ENDPOINT: s3Endpoint(),
        SPUR_AWS_ACCESS_KEY_ID: s3Credentials().accessKeyId,
        SPUR_AWS_SECRET_ACCESS_KEY: s3Credentials().secretAccessKey,
      }),
    );
    await bootstrapBucket(s3, TWIN_BUCKET);
    s3.destroy();
    ({ reads: readsBundle, actions: actionsBundle } = await readsDemoBundle());
  });

  afterAll(async () => {
    prodServer?.close();
    await prodApi?.close();
    proxy?.close();
    await simulator?.close();
    realS3.destroy();
  });

  async function upsert(input: Record<string, unknown>): Promise<string> {
    const data = await asAcme<{ upsertChannel: { channel: { id: string }; errors: unknown[] } }>(
      'mutation ($input: ChannelInput!) { upsertChannel(input: $input) { channel { id } errors { code field } } }',
      { input },
    );
    expect(data.upsertChannel.errors, String(input.code)).toEqual([]);
    return data.upsertChannel.channel.id;
  }

  /**
   * acme's demo route with `demo-out` on the HTTP twin (three quick retries), `demo-in` archived,
   * an sftp channel polled every second that only ever gets a wrong password, and an `s3` channel
   * on the compose S3 server; exported, then acme's channels are put back. Also returns the same
   * bundle with a route `MANUAL-ORDERS` whose inbound channel has no schedule (Q-923): `runRoute`
   * on it never meets a scheduled poll holding the channel's lease.
   */
  async function readsDemoBundle(): Promise<{ reads: Uint8Array; actions: Uint8Array }> {
    const connection = {
      host: sftp.getHost(),
      port: sftp.getMappedPort(22),
      username: SFTP_USER,
      hostKeys: sftpHostKeys,
    };
    const demoIn = {
      id: DEMO_IDS.channels.in,
      code: 'demo-in',
      name: 'demo-in',
      direction: 'IN',
      type: 'sftp',
      settings: {
        ...connection,
        inboundPath: '/upload/in',
        minAgeSeconds: 0,
        postAction: 'delete',
      },
      scheduleCron: '* * * * * *',
    };
    const demoOut = {
      id: DEMO_IDS.channels.out,
      code: 'demo-out',
      name: 'demo-out',
      direction: 'OUT',
      type: 'sftp',
      settings: { ...connection, outboundPath: '/upload/out' },
    };
    await upsert({ ...demoIn, archive: true });
    await upsert({
      ...demoOut,
      type: 'http-out',
      settings: { url: `${proxyUrl}/capture/b608g-bundle`, maxRetries: 3, retryDelaySeconds: 0 },
    });
    await upsert({
      code: 'sftp-auth',
      name: 'sftp-auth',
      direction: 'IN',
      type: 'sftp',
      settings: { ...connection, inboundPath: '/upload/auth', minAgeSeconds: 0 },
      scheduleCron: '* * * * * *',
    });
    await upsert({
      code: 's3-in',
      name: 's3-in',
      direction: 'IN',
      type: 's3',
      settings: {
        bucket: TWIN_BUCKET,
        region: 'us-east-1',
        endpoint: s3Endpoint(),
        forcePathStyle: true,
        prefix: 'b608g-bundle/',
      },
    });
    // The whole configuration: the route needs its grammars, mapping and code lists too.
    const exported = async (): Promise<Uint8Array> => {
      const data = await asAcme<{ exportConfig: { bundle: { id: string } } }>(
        'mutation { exportConfig(scope: { all: true }) { bundle { id } errors { code } } }',
      );
      const stream = await runtime.adapters.blobs.get(
        `t/${SEED_IDS.tenants.acme}/bundles/${data.exportConfig.bundle.id}.zip`,
      );
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks);
    };
    const reads = await exported();
    // Q-923: an unscheduled inbound channel and its own route to `demo-out`, as the demo route's
    // legs are, for the `runRoute` action.
    const manualIn = {
      code: 'manual-in',
      name: 'manual-in',
      direction: 'IN',
      type: 'sftp',
      settings: { ...connection, inboundPath: '/upload/manual', minAgeSeconds: 0 },
    };
    const manualId = await upsert(manualIn);
    const { routes } = await asAcme<{
      routes: {
        code: string;
        mode: string;
        inbound: { editype: string | null; unknownPartnerPolicy: string }[];
      }[];
    }>('{ routes { code mode inbound { editype unknownPartnerPolicy } } }');
    const demo = routes.find((r) => r.code === 'DEMO-ORDERS');
    const leg = demo?.inbound[0];
    if (demo === undefined || leg === undefined) throw new Error('acme has no demo route');
    const manualRoute = (active: boolean) => ({
      code: 'MANUAL-ORDERS',
      name: 'MANUAL-ORDERS',
      mode: demo.mode,
      active,
      settings: {},
      inbound: [{ channelId: manualId, ...leg, seq: 1 }],
      outbound: [{ channelId: DEMO_IDS.channels.out, mergePolicy: { kind: 'none' }, seq: 1 }],
    });
    const upsertRoute = async (input: Record<string, unknown>): Promise<string> => {
      const answer = await asAcme<{
        upsertRoute: { route: { id: string } | null; errors: unknown[] };
      }>(
        'mutation ($input: RouteInput!) { upsertRoute(input: $input) { route { id } errors { code field } } }',
        { input },
      );
      expect(answer.upsertRoute.errors).toEqual([]);
      return answer.upsertRoute.route?.id ?? '';
    };
    const routeId = await upsertRoute(manualRoute(true));
    const actions = await exported();
    // acme as it was for the later exports: the extra route and channel inactive.
    await upsertRoute({ ...manualRoute(false), id: routeId });
    await upsert({ ...manualIn, id: manualId, active: false });
    await upsert(demoIn);
    await upsert(demoOut);
    return { reads, actions };
  }

  const httpOut = { settings: { url: '{twin.url}/capture/{scenario}' } };
  const secrets = { 'demo-in': { password: SFTP_PASSWORD } };
  const drop = { do: 'drop', channel: 'demo-in', file: 'inbound/orders.edi' };
  const status = (code: number, times?: number) => ({
    do: 'fault',
    fault: 'channel',
    channel: 'demo-out',
    mode: 'status',
    status: code,
    ...(times === undefined ? {} : { times }),
  });
  const outFile = { kind: 'file', direction: 'out' };

  /** Format 2 scenarios of set D on the reads bundle, written outside the checkout. */
  async function scenarios(
    manifests: Record<string, Record<string, unknown>>,
    bundleBytes = readsBundle,
  ): Promise<string> {
    const fixture = JSON.parse(await readFile(new URL('scenario.json', FIXTURE), 'utf8'));
    const root = await tempRoot();
    for (const [name, m] of Object.entries(manifests)) {
      const folder = join(root, 'sets', 'D', name);
      await cp(FIXTURE, folder, { recursive: true });
      await writeFile(join(folder, 'bundle.zip'), bundleBytes);
      await writeFile(
        join(folder, 'scenario.json'),
        JSON.stringify({
          format: 2,
          set: 'D',
          tags: ['critical'],
          description: 'Synthetic WP-608g scenario.',
          bundle: 'bundle.zip',
          timeBudgetSeconds: fixture.timeBudgetSeconds,
          ...m,
        }),
      );
    }
    return root;
  }
  const outbound = async () =>
    JSON.parse(await readFile(new URL('scenario.json', FIXTURE), 'utf8')).expect.outbound[0];

  const worker = () => localWorkerStarter({ env, db: app.db, log: silent, runtime });
  /**
   * WP-608i: a worker whose registry has the `s3` channel type, as staging's has: the shared
   * memory runtime labelled `local`, its S3 inbox on the compose S3 server's twin bucket.
   */
  const s3Worker = () =>
    localWorkerStarter({
      env: {
        ...env,
        SPUR_S3_ENDPOINT: s3Endpoint(),
        SPUR_S3_BUCKET: TWIN_BUCKET,
        SPUR_AWS_ACCESS_KEY_ID: s3Credentials().accessKeyId,
        SPUR_AWS_SECRET_ACCESS_KEY: s3Credentials().secretAccessKey,
      },
      db: app.db,
      log: silent,
      runtime: { ...runtime, runtime: 'local' },
    });
  const localTarget = (twinValues?: ReturnType<typeof localTwinValues>, startWorker = worker()) =>
    createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker,
      ...(twinValues === undefined ? {} : { twinValues }),
      twins: {
        ...defaultTwinDrivers,
        ...httpTwinDrivers({ twinUrl: proxyUrl }),
        s3: () =>
          createS3Driver({ clientFactory: realS3, stack: { credentials: s3Credentials() } }),
      },
      archives: folderArchiveStore(join(demoRoot, 'blobs')),
    });
  const made: { tenantId: string; key: string }[] = [];
  const awsConfig = {
    apiUrl: '',
    migrate: { functionName: 'spur-staging-migrate', region: 'eu-west-1' },
    runnerEmail: RUNNER_EMAIL,
    archives: { bucket: ARCHIVE_BUCKET, region: 'us-east-1' },
    twins: { sftp: {}, http: { url: '' }, s3: { bucket: TWIN_BUCKET, region: 'us-east-1' } },
  };
  /** WP-608i: `s3` adds the twin key references, `env` is where `{ env }` ones are read. */
  async function awsRun(
    root: string,
    keys: {
      s3?: Record<string, unknown>;
      env?: Record<string, string>;
      serve?: ReturnType<typeof worker>;
    } = {},
  ) {
    const config = {
      ...awsConfig,
      apiUrl: prodUrl,
      twins: {
        ...awsConfig.twins,
        http: { url: proxyUrl },
        s3: { ...awsConfig.twins.s3, ...keys.s3 },
      },
    };
    const file = join(await tempRoot(), 'stand-in.json');
    await writeFile(file, JSON.stringify(config));
    const target = createAwsTarget({
      config: parseTargetConfig(JSON.stringify(config)),
      invoke: async ({ payload }) => {
        const { command, ...input } = JSON.parse(payload);
        const result = await createTenantWithAdmin(owner.db, input, { clock: new SystemClock() });
        made.push({ tenantId: result.tenantId, key: result.apiKey ?? '' });
        return { payload: JSON.stringify({ command, ...result }) };
      },
      serveTenant: keys.serve ?? worker(),
      s3ClientFactory: standInS3,
      ...(keys.env === undefined ? {} : { env: keys.env }),
    });
    return run(root, ['--target', 'aws', '--target-config', file], target);
  }
  const failures = (r: Awaited<ReturnType<typeof run>>) =>
    Object.fromEntries(
      r.report.sets[0].failures.map((f: { scenario: string; symptoms: string[] }) => [
        f.scenario,
        f.symptoms,
      ]),
    );
  /** Section 17: no key, bucket, prefix, id or payload in what a run printed. */
  function clean(printed: string) {
    expect(printed).not.toContain('spur_');
    for (const value of [
      TWIN_BUCKET,
      ARCHIVE_BUCKET,
      SFTP_PASSWORD,
      ...made.map((m) => m.tenantId),
    ]) {
      expect(printed).not.toContain(value);
    }
    expect(printed).not.toMatch(/PAYLOAD-|t\/[0-9a-f-]{36}\//);
  }

  it('WP-608g AC1 AC2 REQ-CH-009 CR-065 section 2 a 503 for two attempts recovers on the third, a final 400 ends in error with no further attempt; no behaviour is left after a pass or a failure', async () => {
    const expected = await outbound();
    const root = await scenarios({
      'g-recover': {
        secrets,
        channels: { 'demo-out': httpOut },
        steps: [status(503, 2), drop],
        expect: { outbound: [expected] },
      },
      'g-reject': {
        secrets,
        channels: { 'demo-out': httpOut },
        steps: [status(400), drop],
        expect: { artifacts: [{ match: outFile, status: 'error' }] },
      },
      'g-reject-fails': {
        secrets,
        channels: { 'demo-out': httpOut },
        steps: [status(400), drop],
        expect: { outbound: [expected] },
        timeBudgetSeconds: 10,
      },
    });
    attempts.length = 0;
    const aws = await awsRun(root);
    expect(failures(aws)).toEqual({
      'g-reject-fails': [expect.stringContaining('outbound')],
    });
    // REQ-CH-009: per scenario path, the statuses the twin answered the product with.
    const byPath = new Map<string, number[]>();
    for (const a of attempts) byPath.set(a.path, [...(byPath.get(a.path) ?? []), a.status]);
    const answered = [...byPath.values()].map((s) => s.join(',')).sort();
    expect(answered).toEqual(['400', '400', '503,503,200']);
    // AC2: through the twin's control API, nothing is left on any path.
    const left = await (await fetch(`${proxyUrl}/_captures/behaviour`)).json();
    expect(left).toEqual({ behaviours: [] });
    // The same scenarios on --target local give the same results.
    const local = await run(root, [], localTarget());
    expect(failures(local)).toEqual(failures(aws));
    expect(await (await fetch(`${proxyUrl}/_captures/behaviour`)).json()).toEqual({
      behaviours: [],
    });
    clean(aws.printed);
  });

  it('WP-608g AC4 AC5 AC6 AC7 AC8 REQ-API-011 REQ-CH-011 REQ-CH-012 runs, channel health (a refused login too), archives and the s3 twin give the same results on aws as on local', async () => {
    const expected = await outbound();
    const reads = {
      'r-pass': {
        secrets,
        channels: { 'demo-out': httpOut },
        steps: [drop],
        expect: {
          outbound: [expected],
          runs: [{ match: { trigger: 'schedule', route: 'DEMO-ORDERS' }, status: 'ok' }],
          channels: [{ channel: 'demo-in', failures: 0, lastSuccess: 'set' }],
          archives: [{ channel: 'demo-in', name: 'orders.edi', count: 1 }],
        },
      },
      'r-wrong': {
        secrets,
        channels: { 'demo-out': httpOut },
        steps: [drop],
        expect: {
          outbound: [expected],
          runs: [{ match: { trigger: 'resend' }, count: 1 }],
          channels: [{ channel: 'demo-in', errorCode: 'CHANNEL_AUTH' }],
          archives: [{ channel: 'demo-in', name: 'never-*' }],
        },
        timeBudgetSeconds: 15,
      },
      // REQ-CH-005, SPEC-Q-546: a pull channel whose login is refused, observed only.
      'r-auth': {
        secrets: { 'sftp-auth': { password: 'b608g-wrong-password' } },
        steps: [
          { do: 'wait', until: { channels: [{ channel: 'sftp-auth', failures: { min: 1 } }] } },
        ],
        expect: {
          channels: [
            {
              channel: 'sftp-auth',
              failures: { min: 1 },
              lastSuccess: 'unset',
              errorCode: 'CHANNEL_AUTH',
            },
          ],
        },
        timeBudgetSeconds: 30,
      },
      's3-drop': {
        channels: {
          's3-in': {
            settings: {
              bucket: '{twin.bucket}',
              region: '{twin.region}',
              prefix: '{scenario}/in/',
            },
          },
        },
        steps: [{ do: 'drop', channel: 's3-in', file: 'inbound/orders.edi' }],
        expect: { remote: [{ channel: 's3-in', name: 'orders.edi', state: 'present' }] },
        timeBudgetSeconds: 15,
      },
    };
    const local = await run(await scenarios(reads), [], localTarget());
    const shared = {
      's3-shared': {
        channels: { 's3-in': { settings: { bucket: '{twin.bucket}', prefix: 'shared/in/' } } },
        steps: [{ do: 'drop', channel: 's3-in', file: 'inbound/orders.edi' }],
        expect: { remote: [{ channel: 's3-in', name: 'orders.edi', state: 'present' }] },
      },
    };
    const aws = await awsRun(await scenarios({ ...reads, ...shared }));
    const symptoms = failures(local);
    expect(Object.keys(symptoms)).toEqual(['r-wrong']);
    expect(symptoms['r-wrong']).toEqual([
      'archive entry 1 on channel demo-in: expected at least 1 match, got 0 within 15 s',
      'run trigger=resend: expected 1 match, got 0 within 15 s',
      'channel demo-in errorCode expected CHANNEL_AUTH, got none within 15 s',
    ]);
    // CR-065 section 3: on aws, a prefix without the scenario token fails setup naming the channel.
    expect(failures(aws)).toEqual({
      ...symptoms,
      's3-shared': [expect.stringMatching(/^setup failed: channel s3-in: .*scenario token/)],
    });
    // Drops and clean-up touched only the scenario's own keys: nothing is left in the twin bucket.
    expect(
      await localS3({ region: 'us-east-1', forcePathStyle: true }).list(TWIN_BUCKET, ''),
    ).toEqual([]);
    clean(aws.printed);
    clean(local.printed);
  });

  it('WP-608g AC3 REQ-API-006 REQ-API-009 Q-882 retry, resend, reprocess, runRoute and testChannel pass on aws against an API that accepts persisted documents only', async () => {
    const root = await scenarios(
      {
        'a-actions': {
          // Q-923: `manual-in` is polled by `runRoute` only; its twin folder is prepared too.
          secrets: { ...secrets, 'manual-in': { password: SFTP_PASSWORD } },
          channels: { 'demo-out': httpOut },
          steps: [
            status(400),
            drop,
            { do: 'wait', until: { artifacts: [{ match: outFile, status: 'error' }] } },
            { do: 'fault', fault: 'channel', channel: 'demo-out', mode: 'clear' },
            { do: 'action', action: 'retry', target: { match: outFile }, as: 'operator' },
            { do: 'action', action: 'resend', target: { match: outFile } },
            {
              do: 'action',
              action: 'reprocess',
              target: { match: { kind: 'file', direction: 'in' } },
            },
            // Q-923: a route whose inbound channel has no schedule, so no scheduled poll holds its
            // lease when the manual poll comes (Q-300 point 2); the drop above is on DEMO-ORDERS.
            { do: 'action', action: 'runRoute', target: { route: 'MANUAL-ORDERS' } },
            { do: 'action', action: 'testChannel', target: { channel: 'demo-in' } },
          ],
          expect: {
            // Retry, resend and reprocess each deliver once more.
            extraOutbound: [{ channel: 'demo-out', name: '*' }],
            runs: ['retry', 'resend', 'reprocess', 'manual'].map((trigger) => ({
              match: { trigger },
              status: 'ok',
            })),
          },
        },
      },
      actionsBundle,
    );
    const aws = await awsRun(root);
    expect(failures(aws)).toEqual({});
    clean(aws.printed);
  });

  /**
   * WP-608i: acme's demo route with `demo-in` and `demo-out` as `s3` channels on the compose S3
   * server, polled every second; exported, then acme's channels are put back.
   */
  async function s3DemoBundle(): Promise<Uint8Array> {
    const connection = {
      bucket: TWIN_BUCKET,
      region: 'us-east-1',
      endpoint: s3Endpoint(),
      forcePathStyle: true,
    };
    const demo = {
      in: { id: DEMO_IDS.channels.in, code: 'demo-in', name: 'demo-in', direction: 'IN' },
      out: { id: DEMO_IDS.channels.out, code: 'demo-out', name: 'demo-out', direction: 'OUT' },
    };
    await upsert({
      ...demo.in,
      type: 's3',
      settings: { ...connection, prefix: 'b608i/in/', minAgeSeconds: 0, postAction: 'delete' },
      scheduleCron: '* * * * * *',
    });
    await upsert({ ...demo.out, type: 's3', settings: { ...connection, keyPrefix: 'b608i/out/' } });
    const data = await asAcme<{ exportConfig: { bundle: { id: string } } }>(
      'mutation { exportConfig(scope: { all: true }) { bundle { id } errors { code } } }',
    );
    const stream = await runtime.adapters.blobs.get(
      `t/${SEED_IDS.tenants.acme}/bundles/${data.exportConfig.bundle.id}.zip`,
    );
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    // The demo channels as readsDemoBundle leaves them.
    const sftpConnection = {
      host: sftp.getHost(),
      port: sftp.getMappedPort(22),
      username: SFTP_USER,
      hostKeys: sftpHostKeys,
    };
    await upsert({
      ...demo.in,
      type: 'sftp',
      settings: {
        ...sftpConnection,
        inboundPath: '/upload/in',
        minAgeSeconds: 0,
        postAction: 'delete',
      },
      scheduleCron: '* * * * * *',
    });
    await upsert({
      ...demo.out,
      type: 'sftp',
      settings: { ...sftpConnection, outboundPath: '/upload/out' },
    });
    return Buffer.concat(chunks);
  }

  it('WP-608i AC7 Q-704 CR-065 Amendment 1 an inbound and an outbound s3 channel given the twin keys by token pass on aws (one env, one file reference) and on local; a wrong secret gives CHANNEL_AUTH', async () => {
    const creds = s3Credentials();
    const keys = { accessKeyId: '{twin.accessKeyId}', secretAccessKey: '{twin.secretAccessKey}' };
    const bound = (prefix: string) => ({
      bucket: '{twin.bucket}',
      region: '{twin.region}',
      ...(prefix === 'in' ? { prefix: '{scenario}/in/' } : { keyPrefix: '{scenario}/out/' }),
    });
    const keyed = {
      secrets: { 'demo-in': keys, 'demo-out': keys },
      channels: {
        'demo-in': { settings: bound('in') },
        'demo-out': { settings: bound('out') },
      },
    };
    const authFailure = { channel: 'demo-in', errorCode: 'CHANNEL_AUTH' };
    const steps = [{ do: 'drop', channel: 'demo-in', file: 'inbound/orders.edi' }];
    const manifests = {
      's3-keys': {
        ...keyed,
        steps,
        expect: { outbound: [await outbound()] },
        timeBudgetSeconds: 20,
      },
      // The poll of demo-in signs with the channel's keys: a wrong secret is CHANNEL_AUTH.
      's3-keys-auth': {
        ...keyed,
        steps,
        expect: { channels: [authFailure] },
        timeBudgetSeconds: 20,
      },
    };
    const root = await scenarios(manifests, await s3DemoBundle());
    const secretFile = join(await tempRoot(), 's3-secret');
    const reference = {
      accessKeyId: { env: 'B608I_S3_KEY_ID' },
      secretAccessKey: { file: secretFile },
    };
    const env = { B608I_S3_KEY_ID: creds.accessKeyId };
    await writeFile(secretFile, `${creds.secretAccessKey}\n`);
    const right = await awsRun(root, { s3: reference, env, serve: s3Worker() });
    expect(failures(right)).toEqual({
      's3-keys-auth': [expect.stringContaining('errorCode expected CHANNEL_AUTH, got none')],
    });
    await writeFile(secretFile, 'b608i-wrong-secret-access-key\n');
    const wrong = await awsRun(root, { s3: reference, env, serve: s3Worker() });
    expect(failures(wrong)).toEqual({
      's3-keys': [expect.stringContaining('outbound')],
    });
    // The same scenarios on --target local, with the local S3 server's keys (Q-886).
    const local = await run(
      root,
      [],
      localTarget(
        localTwinValues({
          SPUR_AWS_ACCESS_KEY_ID: creds.accessKeyId,
          SPUR_AWS_SECRET_ACCESS_KEY: creds.secretAccessKey,
        }),
        s3Worker(),
      ),
    );
    expect(failures(local)).toEqual(failures(right));
    for (const r of [right, wrong, local]) {
      clean(r.printed);
      for (const value of [creds.accessKeyId, creds.secretAccessKey, 'b608i-wrong-secret']) {
        expect(r.printed).not.toContain(value);
      }
    }
  });
});

describe('WP-608h the as2 twin on the stand-in', () => {
  const PROFILES = { localProfileId: AS2.localProfileId, partnerProfileId: AS2.partnerProfileId };
  let stubRoot: string;
  let as2Bundle: Uint8Array;
  const drops = new MemoryS3Server({ clock: new SystemClock() });
  drops.createBucket(AS2.dropBucket);

  async function upsert(input: Record<string, unknown>): Promise<void> {
    const data = await asAcme<{ upsertChannel: { errors: unknown[] } }>(
      'mutation ($input: ChannelInput!) { upsertChannel(input: $input) { errors { code field } } }',
      { input },
    );
    expect(data.upsertChannel.errors, String(input.code)).toEqual([]);
  }

  /** acme's demo route between two `as2` channels, exported; its sftp channels are put back. */
  async function as2DemoBundle(): Promise<Uint8Array> {
    const connection = {
      host: sftp.getHost(),
      port: sftp.getMappedPort(22),
      username: SFTP_USER,
      hostKeys: sftpHostKeys,
    };
    const demoIn = { id: DEMO_IDS.channels.in, code: 'demo-in', name: 'demo-in', direction: 'IN' };
    const demoOut = {
      id: DEMO_IDS.channels.out,
      code: 'demo-out',
      name: 'demo-out',
      direction: 'OUT',
    };
    await upsert({
      ...demoIn,
      type: 'as2',
      // The bundle's own ids: the scenario binds the twin's over them.
      settings: {
        agreementId: 'a-0123456789abcdef0',
        serverId: 's-0123456789abcdef9',
        ...PROFILES,
        minAgeSeconds: 0,
        postAction: 'delete',
      },
      scheduleCron: '* * * * * *',
    });
    await upsert({
      ...demoOut,
      type: 'as2',
      settings: { connectorId: 'c-0123456789abcdef9', ...PROFILES },
    });
    const data = await asAcme<{ exportConfig: { bundle: { id: string } } }>(
      'mutation { exportConfig(scope: { all: true }) { bundle { id } errors { code } } }',
    );
    const stream = await runtime.adapters.blobs.get(
      `t/${SEED_IDS.tenants.acme}/bundles/${data.exportConfig.bundle.id}.zip`,
    );
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    await upsert({
      ...demoIn,
      type: 'sftp',
      settings: {
        ...connection,
        inboundPath: '/upload/in',
        minAgeSeconds: 0,
        postAction: 'delete',
      },
      scheduleCron: '* * * * * *',
    });
    await upsert({
      ...demoOut,
      type: 'sftp',
      settings: { ...connection, outboundPath: '/upload/out' },
    });
    return Buffer.concat(chunks);
  }

  /**
   * The operator's S3 client: the drop bucket in memory, and the received bucket as the
   * stand-in worker's AS2 stub outbox of Spur's connector, each complete send's files directly
   * under the received prefix (the stub's manifest too, which the twin must leave out).
   */
  const as2S3: S3ClientFactory = (config) => {
    const memory = drops.factory(config);
    const files = new Map<string, string>();
    const outbox = () => join(stubRoot, 'outbox', AS2.spurConnectorId);
    const received = async (prefix: string) => {
      const out: { key: string; size: number; lastModified: Date }[] = [];
      for (const transfer of await readdir(outbox()).catch((): string[] => [])) {
        const names = await readdir(join(outbox(), transfer)).catch((): string[] => []);
        if (!names.includes('manifest.json')) continue;
        for (const name of names) {
          files.set(`${prefix}${name}`, join(outbox(), transfer, name));
          out.push({ key: `${prefix}${name}`, size: 0, lastModified: new Date() });
        }
      }
      return out;
    };
    const path = (key: string) => {
      const file = files.get(key);
      if (file === undefined) throw new Error('no such received key');
      return file;
    };
    return {
      ...memory,
      list: (bucket, prefix, limit) =>
        bucket === AS2.receivedBucket ? received(prefix) : memory.list(bucket, prefix, limit),
      get: async (bucket, key) =>
        bucket === AS2.receivedBucket
          ? Readable.from([await readFile(path(key))])
          : memory.get(bucket, key),
      delete: async (bucket, key) =>
        bucket === AS2.receivedBucket ? rm(path(key), { force: true }) : memory.delete(bucket, key),
    };
  };

  /** The partner connector and Spur's server: the dropped file lands in the agreement's inbox. */
  const transfer = fakeTransfer(async (paths, agreements) => {
    const [agreement] = agreements.values();
    if (agreement === undefined) throw new Error('no agreement');
    const channelId = agreement.baseDirectory.slice(agreement.baseDirectory.lastIndexOf('/') + 1);
    const inbox = stubInboxFolder(stubRoot, channelId);
    await mkdir(inbox, { recursive: true });
    for (const p of paths) {
      const key = p.slice(`/${AS2.dropBucket}/`.length);
      const name = key.slice(key.lastIndexOf('/') + 1);
      const bytes = drops.readObject(AS2.dropBucket, key) ?? new Uint8Array();
      await writeFile(join(inbox, `.${name}.spur-tmp`), bytes);
      await rename(join(inbox, `.${name}.spur-tmp`), join(inbox, name));
    }
  });

  beforeAll(async () => {
    stubRoot = await mkdtemp(join(tmpdir(), 'spur-holdout-as2-'));
    as2Bundle = await as2DemoBundle();
  });

  afterAll(async () => {
    if (stubRoot !== undefined) await rm(stubRoot, { recursive: true, force: true });
  });

  it('WP-608h AC3 AC5 REQ-CH-010 an inbound and an outbound as2 channel bound by {twin.serverId}, {twin.agreementId} and {twin.connectorId} pass on --target aws; the agreement and the scenario keys are gone after', async () => {
    const fixture = JSON.parse(await readFile(new URL('scenario.json', FIXTURE), 'utf8'));
    const root = await tempRoot();
    const folder = join(root, 'sets', 'D', 'as2-orders');
    await cp(FIXTURE, folder, { recursive: true });
    await writeFile(join(folder, 'bundle.zip'), as2Bundle);
    await writeFile(
      join(folder, 'scenario.json'),
      JSON.stringify({
        format: 2,
        set: 'D',
        tags: ['critical'],
        description: 'Synthetic WP-608h scenario.',
        bundle: 'bundle.zip',
        timeBudgetSeconds: fixture.timeBudgetSeconds,
        channels: {
          'demo-in': {
            settings: { serverId: '{twin.serverId}', agreementId: '{twin.agreementId}' },
          },
          'demo-out': { settings: { connectorId: '{twin.connectorId}' } },
        },
        steps: [{ do: 'drop', channel: 'demo-in', file: 'inbound/orders.edi' }],
        expect: { outbound: fixture.expect.outbound, artifacts: fixture.expect.artifacts },
      }),
    );
    const config = {
      apiUrl,
      migrate: { functionName: 'spur-staging-migrate', region: 'eu-west-1' },
      runnerEmail: RUNNER_EMAIL,
      twins: { as2: AS2 },
    };
    const file = join(await tempRoot(), 'stand-in.json');
    await writeFile(file, JSON.stringify(config));
    const made: string[] = [];
    const target = createAwsTarget({
      config: parseTargetConfig(JSON.stringify(config)),
      invoke: async ({ payload }) => {
        const { command, ...input } = JSON.parse(payload);
        const result = await createTenantWithAdmin(owner.db, input, { clock: new SystemClock() });
        made.push(result.tenantId);
        return { payload: JSON.stringify({ command, ...result }) };
      },
      serveTenant: localWorkerStarter({
        env: { ...env, SPUR_AS2_STUB_DIR: stubRoot },
        db: app.db,
        log: silent,
        runtime,
      }),
      s3ClientFactory: as2S3,
      as2Transfer: transfer,
    });
    const result = await run(root, ['--target', 'aws', '--target-config', file], target);
    if (result.code !== 0) console.error(JSON.stringify(result.report.sets[0]?.failures));
    expect(result.report.sets[0]).toMatchObject({ set: 'D', total: 1, passed: 1, failures: [] });
    expect(result.code).toBe(0);
    // One transfer on the partner connector; the agreement was made and deleted.
    expect(transfer.transfers.map((t) => t.connectorId)).toEqual([AS2.partnerConnectorId]);
    expect(transfer.agreements.size).toBe(0);
    expect(transfer.deletes).toBe(1);
    // The scenario's drop key and received file are gone; the stub's manifest is not the twin's.
    expect(drops.keys(AS2.dropBucket)).toEqual([]);
    const outbox = join(stubRoot, 'outbox', AS2.spurConnectorId);
    for (const t of await readdir(outbox)) {
      expect(await readdir(join(outbox, t))).toEqual(['manifest.json']);
    }
    // AC5: no Transfer Family id, bucket, key, tenant or content in what was printed.
    for (const value of [
      AS2.serverId,
      AS2.spurConnectorId,
      AS2.partnerConnectorId,
      AS2.dropBucket,
      AS2.receivedBucket,
      AS2.inboxBucket,
      ...made,
    ]) {
      expect(result.printed).not.toContain(value);
    }
    expect(result.printed).not.toMatch(/a-[0-9a-f]{17}|PAYLOAD-|drop\/as2-/);
  });
});
