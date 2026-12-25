import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startLocalServer } from '@spur/api/src/node-adapter.ts';
import { buildApi } from '@spur/api/src/wiring.ts';
import {
  createDbClient,
  type DbClient,
  DEMO_CODES,
  DEMO_IDS,
  generateApiKeyFor,
  hashApiKey,
  SEED_IDS,
  seed,
  seedDemoRoute,
  withTenant,
} from '@spur/db';
import { apiKey } from '@spur/db/schema';
import { type BundleContent, buildBundleArchive, readBundleArchive } from '@spur/domain';
import type { LogSink } from '@spur/engine';
import { compileMapping } from '@spur/script-runtime';
import { buildLocalRuntime, demoRouteInput, type LocalRuntime } from '@spur/worker/local';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {} from '../../../packages/db/test/global-setup.ts';
import { migratedDatabase, type TestDatabase } from '../../../packages/db/test/helpers.ts';
import { main } from '../src/cli.ts';
import { createLocalTarget } from '../src/local/target.ts';
import { defaultTwinDrivers, mailTwinDrivers } from '../src/local/twins/index.ts';
import { localWorkerStarter } from '../src/local/worker.ts';
import type { Target } from '../src/target.ts';
import { tempRoot } from './helpers.ts';

// WP-314l AC1 to AC7: `action` steps (CR-037 section 9) run by the CLI against the local stack:
// the API on a random port and the WP-310 worker in this process on one `pnpm dev:lite` adapter set,
// PostgreSQL, the compose SFTP twin and Mailpit from Testcontainers on random ports. Each scenario
// gets a fresh tenant whose seeded developer, operator and viewer are members with a key each.

const silent: LogSink = { info() {}, warn() {}, error() {} };
const INBOUND = new URL(
  './fixtures/synthetic/sets/A/orders-to-json/inbound/orders.edi',
  import.meta.url,
);
const EXPECTED = new URL(
  './fixtures/synthetic/sets/A/orders-to-json/expected/order.json',
  import.meta.url,
);
const MAPPING_SOURCE = new URL(
  '../../../packages/test-fixtures/mappings/samples/edifact-orders-to-json/mapping.ts',
  import.meta.url,
);
const REASON = 'holdout-discard-reason-text';
const SFTP_USER = 'spur';
const SFTP_PASSWORD = 'int-test-sftp-password';
const SMTP_PASSWORD = 'int-test-smtp-password';
const MAIL_TLS = new URL('../../../docker/mail-tls/', import.meta.url);
const MAIL_CA = readFileSync(new URL('dev-only-ca.pem', MAIL_TLS), 'utf8');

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
let sftp: StartedTestContainer;
let sftpHostKeys: string[];
let mailpit: StartedTestContainer;

const url = (c: TestDatabase['app']) =>
  `postgres://${c.user}:${encodeURIComponent(String(c.password))}@${c.host}:${c.port}/${c.database}`;
const pgConfig = (c: TestDatabase['app']) => ({
  host: c.host,
  port: c.port,
  database: c.database,
  user: c.user,
  password: c.password,
});

/** The image docker/compose.yaml pins for one service. */
function composeImage(service: string): string {
  const compose = readFileSync(new URL('../../../docker/compose.yaml', import.meta.url), 'utf8');
  const image = new RegExp(`^ {2}${service}:\\n {4}image: (\\S+)$`, 'm').exec(compose)?.[1];
  if (image === undefined) throw new Error(`docker/compose.yaml has no ${service} image`);
  return image;
}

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

async function upsertChannel(input: Record<string, unknown>): Promise<void> {
  const data = await asAcme<{ upsertChannel: { errors: unknown[] } }>(
    `mutation HoldoutTwin($input: ChannelInput!) {
      upsertChannel(input: $input) { channel { id } errors { code field } }
    }`,
    { input },
  );
  expect(data.upsertChannel.errors).toEqual([]);
}

/** Exports acme's configuration through the API, as an admin would. */
async function exportBundle(): Promise<Uint8Array> {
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

const DEMO_MAPPING = 'DEMO-ORDERS-JSON';
/** The draft's order number: the demo mapping's with a suffix, so its output differs. */
const DRAFT_SUFFIX = '-V2';

/**
 * WP-537 (Q-526): the exported bundle with a draft of the demo mapping and two test cases that
 * pass against it (the synthetic order and the draft's expected JSON), as a scenario author
 * builds one.
 */
async function withDraft(bundle: Uint8Array): Promise<{ bytes: Uint8Array; expected: string }> {
  const read = readBundleArchive(bundle);
  if (!read.ok) throw new Error(read.message);
  const original = await readFile(MAPPING_SOURCE, 'utf8');
  const source = original.replace('orderNumber: po,', `orderNumber: \`\${po}${DRAFT_SUFFIX}\`,`);
  expect(source).not.toBe(original);
  const compiled = await compileMapping({ entry: { path: 'mapping.ts', source } });
  if (!compiled.ok) throw new Error('the draft does not compile');
  const order = JSON.parse(await readFile(EXPECTED, 'utf8'));
  order.header.orderNumber = `${order.header.orderNumber}${DRAFT_SUFFIX}`;
  const expected = `${JSON.stringify(order, null, 2)}\n`;
  const input = (await readFile(INBOUND)).toString('base64');
  const testCase = (name: string) => ({
    name,
    ctxFixture: { partners: { from: { code: 'RETAILCO' } } },
    input,
    expected: Buffer.from(expected).toString('base64'),
  });
  const mappings = read.content.mappings.map((m) => {
    if (m.code !== DEMO_MAPPING) return m;
    const versions = m.versions as { version: number }[];
    return {
      ...m,
      draft: {
        version: Math.max(0, ...versions.map((v) => v.version)) + 1,
        source,
        compiledJs: compiled.compiledJs,
        sourceMap: compiled.sourceMap,
        sdkVersion: compiled.sdkVersion,
        sourceHash: compiled.sourceHash,
        notes: null,
      },
      testCases: [testCase('order'), testCase('order-again')],
    };
  });
  expect(mappings).not.toEqual(read.content.mappings);
  const { manifest } = read;
  const content: BundleContent = { ...read.content, mappings };
  const meta = {
    bundleId: randomUUID(),
    sourceTenant: manifest.sourceTenant,
    sourceEnv: manifest.sourceEnv,
    exportedAt: manifest.exportedAt,
    scope: manifest.scope,
  };
  return { bytes: buildBundleArchive(content, meta).bytes, expected };
}

/** Writes a format 2 scenario of set B with the synthetic order and its expected JSON. */
async function writeScenario(
  root: string,
  name: string,
  bundle: Uint8Array,
  manifest: Record<string, unknown>,
): Promise<void> {
  const folder = join(root, 'sets', 'B', name);
  await mkdir(join(folder, 'inbound'), { recursive: true });
  await mkdir(join(folder, 'expected'), { recursive: true });
  await cp(fileURLToPath(INBOUND), join(folder, 'inbound', 'orders.edi'));
  await cp(fileURLToPath(EXPECTED), join(folder, 'expected', 'order.json'));
  await writeFile(join(folder, 'bundle.zip'), bundle);
  await writeFile(
    join(folder, 'scenario.json'),
    JSON.stringify({
      format: 2,
      set: 'B',
      tags: ['critical'],
      description: `Synthetic: ${name}.`,
      bundle: 'bundle.zip',
      timeBudgetSeconds: 90,
      ...manifest,
    }),
  );
}

const drop = { do: 'drop', channel: 'demo-in', file: 'inbound/orders.edi' };
const outFile = { kind: 'file', direction: 'out', channel: 'demo-out' };
const json = (channel: string) => ({
  channel,
  name: '*',
  file: 'expected/order.json',
  compare: 'semantic',
});

async function runSet(target: Target, root: string) {
  const out: string[] = [];
  const reportFile = join(await tempRoot(), 'report.json');
  const code = await main(['run', '--scenarios', root, '--set', 'B', '--report', reportFile], {
    env: {},
    out: (t) => out.push(t),
    err: (t) => out.push(t),
    target: async () => target,
  });
  const report = JSON.parse(await readFile(reportFile, 'utf8'));
  return { code, report, printed: out.join('') + JSON.stringify(report) };
}

beforeAll(async () => {
  const tls = [{ source: fileURLToPath(MAIL_TLS), target: '/spur-mail-tls' }];
  const containers = Promise.all([
    new GenericContainer(composeImage('sftp'))
      .withCommand([`${SFTP_USER}:${SFTP_PASSWORD}:1001::upload`])
      .withExposedPorts(22)
      .withWaitStrategy(Wait.forLogMessage(/Server listening on/))
      .start(),
    new GenericContainer(composeImage('mailpit'))
      .withEnvironment({
        MP_SMTP_TLS_CERT: '/spur-mail-tls/dev-only-server.pem',
        MP_SMTP_TLS_KEY: '/spur-mail-tls/dev-only-server-key.pem',
        MP_SMTP_REQUIRE_STARTTLS: 'true',
        MP_SMTP_AUTH: `spur:${SMTP_PASSWORD}`,
      })
      .withCopyDirectoriesToContainer(tls)
      .withExposedPorts(1025, 8025)
      .withWaitStrategy(Wait.forHttp('/readyz', 8025))
      .withStartupTimeout(120_000)
      .start(),
  ]);
  database = await migratedDatabase();
  owner = createDbClient(pgConfig(database.owner));
  app = createDbClient(pgConfig(database.app));
  await seed(owner.db);
  demoRoot = await mkdtemp(join(tmpdir(), 'spur-holdout-actions-'));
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
  [sftp, mailpit] = await containers;
  const prints = await sftp.exec([
    'sh',
    '-c',
    'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done',
  ]);
  sftpHostKeys = [...prints.output.matchAll(/SHA256:[A-Za-z0-9+/]{43}/g)].map((m) => m[0]);
});

afterAll(async () => {
  apiServer?.close();
  blobServer?.close();
  await api?.close();
  await runtime?.close();
  await owner?.close();
  await app?.close();
  await Promise.all([sftp?.stop(), mailpit?.stop()]);
  if (demoRoot !== undefined) await rm(demoRoot, { recursive: true, force: true });
});

describe('WP-314l operator actions and roles on the local stack', () => {
  it('WP-314l AC1 AC2 AC3 AC5 AC7 retry, resend to another channel, discard and publishMapping as each role', async () => {
    const { outboundFolder } = await demoRouteInput(demoRoot);
    const altFolder = join(demoRoot, 'alt-out');
    await upsertChannel({
      code: 'alt-out',
      name: 'alt-out',
      direction: 'OUT',
      type: 'localdir',
      settings: { folder: altFolder },
    });
    const bundle = await exportBundle();
    const root = await tempRoot();
    // AC1: the outbound twin is "stopped" (its folder refuses writes, CHANNEL_AUTH, so the file
    // ends `error` at once instead of waiting for the 1 to 240 minute backoff) and back before the
    // operator's retry.
    await writeScenario(root, 'retry-after-twin-back', bundle, {
      steps: [
        drop,
        { do: 'wait', until: { errors: [{ match: outFile, code: 'CHANNEL_AUTH' }] } },
        { do: 'action', action: 'retry', target: { match: outFile }, as: 'operator' },
      ],
      expect: {
        outbound: [json('demo-out')],
        artifacts: [{ match: outFile, count: 1, status: 'ok', stage: 'sent' }],
      },
    });
    // AC2: resent on alt-out; listed in expect.outbound, so "No unexpected files" accepts it.
    await writeScenario(root, 'resend-to-alt', bundle, {
      steps: [
        drop,
        { do: 'wait', until: { artifacts: [{ match: outFile, stage: 'sent' }] } },
        {
          do: 'action',
          action: 'resend',
          target: { match: outFile },
          channel: 'alt-out',
          as: 'operator',
        },
      ],
      expect: { outbound: [json('demo-out'), json('alt-out')] },
    });
    // AC3: a viewer is refused and the file stays in error; an operator discards it.
    await writeScenario(root, 'discard-by-role', bundle, {
      steps: [
        drop,
        { do: 'wait', until: { errors: [{ match: outFile, code: 'CHANNEL_AUTH' }] } },
        {
          do: 'action',
          action: 'discard',
          target: { match: outFile },
          reason: REASON,
          as: 'viewer',
          expect: 'forbidden',
        },
        {
          do: 'wait',
          until: { artifacts: [{ match: outFile, status: 'error' }] },
          timeoutSeconds: 5,
        },
        {
          do: 'action',
          action: 'discard',
          target: { match: outFile },
          reason: REASON,
          as: 'operator',
        },
      ],
      expect: { artifacts: [{ match: outFile, count: 1, status: 'discarded' }] },
    });
    // AC5, WP-537 AC3: an operator is below publishMapping's minimum; a developer publishes the
    // bundle's draft, whose test cases came with the bundle and pass, and the next file is
    // translated with the new version.
    const drafted = await withDraft(bundle);
    await writeScenario(root, 'publish-by-role', drafted.bytes, {
      steps: [
        {
          do: 'action',
          action: 'publishMapping',
          target: { mapping: DEMO_MAPPING },
          as: 'operator',
          expect: 'forbidden',
        },
        {
          do: 'action',
          action: 'publishMapping',
          target: { mapping: DEMO_MAPPING },
          as: 'developer',
        },
        drop,
        { do: 'wait', until: { artifacts: [{ match: outFile, stage: 'sent' }] } },
      ],
      expect: {
        outbound: [{ ...json('demo-out'), file: 'expected/order-v2.json' }],
      },
    });
    await writeFile(
      join(root, 'sets', 'B', 'publish-by-role', 'expected', 'order-v2.json'),
      drafted.expected,
    );

    const local = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: localWorkerStarter({ env, db: app.db, log: silent, runtime }),
    });
    const target: Target = {
      async open(setup) {
        const session = await local.open(setup);
        const stopped = setup.name !== 'resend-to-alt' && setup.name !== 'publish-by-role';
        if (stopped) await chmod(outboundFolder, 0o555);
        const back = () => chmod(outboundFolder, 0o755);
        return {
          ...session,
          graphql: async (role, query, variables) => {
            if (query.includes('retryArtifacts')) await back();
            return session.graphql?.(role, query, variables) ?? { errors: ['NONE'] };
          },
          close: async () => {
            await back();
            await session.close();
          },
        };
      },
      close: () => local.close(),
    };
    const { code, report, printed } = await runSet(target, root);
    expect(report.sets[0]).toMatchObject({ set: 'B', total: 4, passed: 4, failures: [] });
    expect(code).toBe(0);
    // AC7: no reason text, key or id in the output.
    expect(printed).not.toContain(REASON);
    expect(printed).not.toMatch(/spur_|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/);
  });

  it('WP-314l AC4 AC6 AC7 runRoute receives an sftp drop without its schedule; testChannel with a wrong secret fails with CHANNEL_AUTH', async () => {
    // A schedule that never fires during the test: only runRoute can poll the drop (section 8 manual).
    await upsertChannel({
      id: DEMO_IDS.channels.in,
      code: DEMO_CODES.in,
      name: DEMO_CODES.in,
      direction: 'IN',
      type: 'sftp',
      scheduleCron: '0 0 1 1 *',
      settings: {
        host: sftp.getHost(),
        port: sftp.getMappedPort(22),
        username: SFTP_USER,
        hostKeys: sftpHostKeys,
        inboundPath: '/upload/in',
        minAgeSeconds: 0,
        postAction: 'delete',
      },
    });
    const sftpBundle = await exportBundle();
    await upsertChannel({
      id: DEMO_IDS.channels.out,
      code: DEMO_CODES.out,
      name: DEMO_CODES.out,
      direction: 'OUT',
      type: 'smtp',
      settings: {
        host: mailpit.getHost(),
        port: mailpit.getMappedPort(1025),
        security: 'starttls',
        caCertificate: MAIL_CA,
        from: 'edi@spur.example',
        to: ['orders@partner.example'],
        subject: 'Spur {artifactId}',
      },
    });
    const smtpBundle = await exportBundle();
    const root = await tempRoot();
    await writeScenario(root, 'run-route-now', sftpBundle, {
      secrets: { 'demo-in': { password: SFTP_PASSWORD } },
      steps: [
        drop,
        { do: 'action', action: 'runRoute', target: { route: DEMO_CODES.route }, as: 'operator' },
      ],
      expect: {
        outbound: [json('demo-out')],
        artifacts: [
          { match: { kind: 'file', direction: 'in', filename: 'orders.edi' }, status: 'ok' },
        ],
      },
    });
    await writeScenario(root, 'test-channel-wrong-secret', smtpBundle, {
      secrets: { 'demo-out': { username: 'spur', password: 'not-the-smtp-password' } },
      steps: [
        {
          do: 'action',
          action: 'testChannel',
          target: { channel: 'demo-out' },
          as: 'viewer',
          expect: 'forbidden',
        },
        {
          do: 'action',
          action: 'testChannel',
          target: { channel: 'demo-out' },
          as: 'developer',
          expect: 'test-failed',
          code: 'CHANNEL_AUTH',
        },
      ],
    });
    const target = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: localWorkerStarter({ env, db: app.db, log: silent, runtime }),
      twins: {
        ...defaultTwinDrivers,
        ...mailTwinDrivers({
          smtp: { apiUrl: `http://${mailpit.getHost()}:${mailpit.getMappedPort(8025)}` },
        }),
      },
    });
    const { code, report, printed } = await runSet(target, root);
    expect(report.sets[0]).toMatchObject({ set: 'B', total: 2, passed: 2, failures: [] });
    expect(code).toBe(0);
    for (const leak of [SFTP_PASSWORD, SMTP_PASSWORD, 'not-the-smtp-password', '/upload']) {
      expect(printed).not.toContain(leak);
    }
  });
});
