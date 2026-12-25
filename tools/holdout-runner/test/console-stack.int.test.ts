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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {} from '../../../packages/db/test/global-setup.ts';
import { migratedDatabase, type TestDatabase } from '../../../packages/db/test/helpers.ts';
import { main } from '../src/cli.ts';
import { type ConsoleRunner, consoleRunner } from '../src/console/index.ts';
import { webManifest } from '../src/console/server.ts';
import { createLocalTarget } from '../src/local/target.ts';
import { localWorkerStarter } from '../src/local/worker.ts';
import type { GraphqlAnswer, Role, Target } from '../src/target.ts';
import { tempRoot } from './helpers.ts';

// WP-314m AC1 to AC4, AC6 and AC7 on the local stack (integration tag): set C scenarios whose
// `console` steps sign in to the built web console (`next start` on a random loopback port, on
// the scenario's API) through mock-oauth2-server (Testcontainers, random port) as the scenario
// tenant's seeded operator, viewer or developer, in headless Chromium. The API runs in this
// process on a random port and the WP-310 worker on one `pnpm dev:lite` adapter set, as in
// actions.int.test.ts. Needs the web app built: turbo builds it before test:int (`^build`).

const silent: LogSink = { info() {}, warn() {}, error() {} };
const FIXTURES = new URL('./fixtures/synthetic/sets/A/orders-to-json/', import.meta.url);
const DOCKER = new URL('../../../docker/', import.meta.url);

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
let oidc: StartedTestContainer;
let issuer: string;

const url = (c: TestDatabase['app']) =>
  `postgres://${c.user}:${encodeURIComponent(String(c.password))}@${c.host}:${c.port}/${c.database}`;
const pgConfig = (c: TestDatabase['app']) => ({
  host: c.host,
  port: c.port,
  database: c.database,
  user: c.user,
  password: c.password,
});

function composeImage(service: string): string {
  const compose = readFileSync(new URL('compose.yaml', DOCKER), 'utf8');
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

/** Exports acme's configuration (the demo route) through the API, as an admin would. */
async function exportBundle(): Promise<Uint8Array> {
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
    body: JSON.stringify({
      query: 'mutation { exportConfig(scope: { all: true }) { bundle { id } errors { code } } }',
    }),
  });
  const body = (await response.json()) as { data: { exportConfig: { bundle: { id: string } } } };
  const stream = await runtime.adapters.blobs.get(
    `t/${SEED_IDS.tenants.acme}/bundles/${body.data.exportConfig.bundle.id}.zip`,
  );
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function writeScenario(
  root: string,
  name: string,
  bundle: Uint8Array,
  manifest: Record<string, unknown>,
): Promise<void> {
  const folder = join(root, 'sets', 'C', name);
  await mkdir(join(folder, 'inbound'), { recursive: true });
  await mkdir(join(folder, 'expected'), { recursive: true });
  await cp(
    fileURLToPath(new URL('inbound/orders.edi', FIXTURES)),
    join(folder, 'inbound', 'orders.edi'),
  );
  await cp(
    fileURLToPath(new URL('expected/order.json', FIXTURES)),
    join(folder, 'expected', 'order.json'),
  );
  await writeFile(join(folder, 'bundle.zip'), bundle);
  await writeFile(
    join(folder, 'scenario.json'),
    JSON.stringify({
      format: 2,
      set: 'C',
      tags: ['critical'],
      description: `Synthetic: ${name}.`,
      bundle: 'bundle.zip',
      timeBudgetSeconds: 240,
      ...manifest,
    }),
  );
}

type Call = (role: Role, query: string, v: Record<string, unknown>) => Promise<GraphqlAnswer>;

/** Uploads one file as the tenant's admin, as the studio's test-case dialog does. */
async function upload(call: Call, purpose: string, file: URL | Buffer): Promise<string> {
  const answer = await call(
    'admin',
    `mutation HoldoutUpload($purpose: UploadPurpose!, $filename: String!) {
      createUpload(purpose: $purpose, filename: $filename) { uploadKey url headers }
    }`,
    { purpose, filename: 'case' },
  );
  const { uploadKey, url, headers } = (
    answer.data as {
      createUpload: { uploadKey: string; url: string; headers: Record<string, string> };
    }
  ).createUpload;
  const body = file instanceof URL ? await readFile(file) : file;
  const put = await fetch(url, { method: 'PUT', headers, body: new Uint8Array(body) });
  if (!put.ok) throw new Error(`upload failed (${put.status})`);
  return uploadKey;
}

/**
 * SPEC-Q-582: a bundle carries test-case metadata without files, and a journey has no upload
 * item, so the scenario tenant's mapping gets a passing test case here, before the journey.
 */
async function addTestCase(call: Call): Promise<void> {
  const list = await call('admin', 'query { mappings { id code } }', {});
  const mapping = (list.data as { mappings: { id: string; code: string }[] }).mappings.find(
    (m) => m.code === 'DEMO-ORDERS-JSON',
  );
  const upsert = async (expected: Buffer): Promise<void> => {
    const answer = await call(
      'admin',
      `mutation HoldoutCase($input: MappingTestCaseInput!) {
        upsertMappingTestCase(input: $input) { testCase { id } errors { code } }
      }`,
      {
        input: {
          mappingId: mapping?.id,
          name: 'Sample order',
          inputUploadKey: await upload(
            call,
            'MAPPING_TEST_INPUT',
            new URL('inbound/orders.edi', FIXTURES),
          ),
          expectedUploadKey: await upload(call, 'MAPPING_TEST_EXPECTED', expected),
          ctxFixture: { partners: { from: { code: 'RETAILCO' } } },
        },
      },
    );
    const payload = (
      answer.data as
        | { upsertMappingTestCase?: { testCase: { id: string } | null; errors: unknown[] } }
        | undefined
    )?.upsertMappingTestCase;
    if (answer.errors.length > 0 || payload?.errors.length !== 0 || !payload.testCase) {
      throw new Error(`adding the test case failed: ${JSON.stringify(answer)}`);
    }
  };
  // The expected output as the test bench compares it: the fixture, with quantities as written.
  const expected = (await readFile(new URL('expected/order.json', FIXTURES), 'utf8')).replace(
    '"quantity": 12.0',
    '"quantity": 12',
  );
  await upsert(Buffer.from(expected));
}

const drop = { do: 'drop', channel: 'demo-in', file: 'inbound/orders.edi' };
const outFile = { kind: 'file', direction: 'out', channel: 'demo-out' };
const sentJson = {
  channel: 'demo-out',
  name: '*',
  file: 'expected/order.json',
  compare: 'semantic',
};
const failedOut = { do: 'wait', until: { errors: [{ match: outFile, code: 'CHANNEL_AUTH' }] } };

beforeAll(async () => {
  const container = new GenericContainer(composeImage('mock-oauth2-server'))
    .withEnvironment({ SERVER_PORT: '8080', JSON_CONFIG_PATH: '/config/config.json' })
    .withCopyFilesToContainer([
      {
        source: fileURLToPath(new URL('mock-oauth2-server/config.json', DOCKER)),
        target: '/config/config.json',
      },
    ])
    .withExposedPorts(8080)
    .withWaitStrategy(Wait.forHttp('/spur-local/.well-known/openid-configuration', 8080))
    .withStartupTimeout(120_000)
    .start();
  database = await migratedDatabase();
  owner = createDbClient(pgConfig(database.owner));
  app = createDbClient(pgConfig(database.app));
  await seed(owner.db);
  demoRoot = await mkdtemp(join(tmpdir(), 'spur-holdout-console-'));
  await seedDemoRoute(app.db, await demoRouteInput(demoRoot));
  oidc = await container;
  issuer = `http://127.0.0.1:${oidc.getMappedPort(8080)}/spur-local`;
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
  // The console's user tokens come from this run's mock-oauth2-server, and the built console
  // sends persisted document ids only, so the API loads the web manifest (as local/env.ts does).
  api = buildApi(
    { ...env, PORT: '0', SPUR_OIDC_ISSUER: issuer, SPUR_PERSISTED_DOCUMENTS: webManifest() },
    silent,
    runtime.adapters,
  );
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
  await oidc?.stop();
  if (demoRoot !== undefined) await rm(demoRoot, { recursive: true, force: true });
});

describe('WP-314m console journeys on the local stack', () => {
  it('WP-314m AC1 AC2 AC3 AC4 AC6 AC7 retry by pointer and keyboard, a viewer without Retry, a developer publishing a mapping', async () => {
    const { outboundFolder } = await demoRouteInput(demoRoot);
    const bundle = await exportBundle();
    const root = await tempRoot();
    const retryJourney = [
      { goto: { screen: 'errors' } },
      { see: { role: 'row', name: '*CHANNEL_AUTH*', count: 1 } },
      { check: { label: 'Select all on this page' } },
      { click: { role: 'button', name: 'Retry selected (1)' } },
      { audit: {} },
    ];
    // AC1: the outbound twin refuses writes (CHANNEL_AUTH, so the file ends `error` at once) and
    // is back before the journey; the operator retries from the Errors screen.
    const sent = {
      outbound: [sentJson],
      artifacts: [{ match: outFile, count: 1, status: 'ok', stage: 'sent' }],
    };
    const afterRetry = { do: 'wait', until: { artifacts: [{ match: outFile, stage: 'sent' }] } };
    await writeScenario(root, 'console-retry', bundle, {
      steps: [
        drop,
        failedOut,
        { do: 'console', as: 'operator', journey: retryJourney },
        afterRetry,
      ],
      expect: sent,
    });
    // AC4: the same journey with the keyboard only.
    await writeScenario(root, 'console-retry-keyboard', bundle, {
      steps: [
        drop,
        failedOut,
        { do: 'console', as: 'operator', input: 'keyboard', journey: retryJourney },
        afterRetry,
      ],
      expect: sent,
    });
    // AC2 and AC6: Errors is an operator screen (REQ-WEB-004), so a viewer finds no Retry button
    // there; the page audits clean in the dark theme.
    await writeScenario(root, 'console-viewer', bundle, {
      steps: [
        drop,
        failedOut,
        {
          do: 'console',
          as: 'viewer',
          theme: 'dark',
          journey: [
            { goto: { screen: 'errors' } },
            { notSee: { role: 'button', name: 'Retry selected*' } },
            { audit: {} },
          ],
        },
      ],
      expect: { artifacts: [{ match: outFile, count: 1, status: 'error' }] },
    });
    // AC3: a developer saves a draft and publishes it in the mapping studio; the next file is sent.
    await writeScenario(root, 'console-publish', bundle, {
      steps: [
        {
          do: 'console',
          as: 'developer',
          journey: [
            { goto: { item: { type: 'mapping', code: 'DEMO-ORDERS-JSON' } } },
            { click: { role: 'button', name: 'Save draft' } },
            { see: { role: 'button', name: 'Publish' } },
            { click: { role: 'button', name: 'Publish' } },
            { click: { role: 'button', name: 'Publish version 2' } },
            { notSee: { role: 'dialog', name: '*' } },
          ],
        },
        drop,
      ],
      expect: sent,
    });
    // A journey that fails: its symptom has the step and item, never page text or ids (AC7).
    await writeScenario(root, 'console-missing-button', bundle, {
      tags: ['standard'],
      steps: [
        {
          do: 'console',
          as: 'operator',
          journey: [
            { goto: { screen: 'errors' } },
            { fill: { label: 'Reason', text: 'FIELD-VALUE-NEVER-PRINTED' } },
          ],
        },
      ],
      expect: {},
    });

    const local = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: localWorkerStarter({ env, db: app.db, log: silent, runtime }),
    });
    /** The admin GraphQL call of the publish scenario, kept for the check after the run. */
    let publishCall: Call | undefined;
    const back = () => chmod(outboundFolder, 0o755);
    const target: Target = {
      async open(setup) {
        const session = await local.open(setup);
        if (setup.name === 'console-publish') {
          publishCall = session.graphql;
          if (publishCall !== undefined) await addTestCase(publishCall);
        } else if (setup.name !== 'console-missing-button') await chmod(outboundFolder, 0o555);
        return {
          ...session,
          close: async () => {
            await back();
            await session.close();
          },
        };
      },
      close: () => local.close(),
    };
    const browsers = consoleRunner({
      env: { PATH: process.env.PATH, HOME: process.env.HOME, SPUR_OIDC_ISSUER: issuer },
    });
    // The twin is back before each journey, except the viewer's, whose file must stay in error.
    const journeys: ConsoleRunner = {
      open(session) {
        const scenario = browsers.open(session);
        return {
          async journey(step, run) {
            if (step.as !== 'viewer') await back();
            return scenario.journey(step, run);
          },
          close: () => scenario.close(),
        };
      },
      close: () => browsers.close(),
    };
    const out: string[] = [];
    const reportFile = join(await tempRoot(), 'report.json');
    const code = await main(['run', '--scenarios', root, '--set', 'C', '--report', reportFile], {
      env: {},
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      target: async () => target,
      run: { console: journeys },
    });
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    expect(report.sets[0].failures).toMatchObject([
      {
        scenario: 'console-missing-button',
        step: 1,
        symptoms: [
          'step 1 (console): item 2 (fill): found 0 of field labelled "Reason" within 10 s, expected 1',
        ],
      },
    ]);
    expect(report.sets[0]).toMatchObject({ set: 'C', total: 5, passed: 4 });
    expect(code).toBe(0);
    // AC7: no field value, page text, URL or id anywhere in the output.
    const printed = out.join('') + JSON.stringify(report);
    expect(printed).not.toContain('FIELD-VALUE-NEVER-PRINTED');
    expect(printed).not.toMatch(/https?:|holdout-[0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-/);

    // AC3: the journey published version 2, and the file dropped after it used that version.
    const call = publishCall;
    if (call === undefined) throw new Error('the publish scenario did not run');
    const mappings = await call(
      'admin',
      'query { mappings { code currentVersion { version } } }',
      {},
    );
    expect(mappings.data).toMatchObject({
      mappings: [{ code: 'DEMO-ORDERS-JSON', currentVersion: { version: 2 } }],
    });
    const used = await call(
      'admin',
      `query { artifacts(filter: { from: "2000-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z" }) {
        edges { node { kind mappingVersion { version } } } } }`,
      {},
    );
    const versions = (
      used.data as {
        artifacts: { edges: { node: { mappingVersion: { version: number } | null } }[] };
      }
    ).artifacts.edges
      .map((e) => e.node.mappingVersion?.version)
      .filter((v) => v !== undefined);
    expect(versions.length).toBeGreaterThan(0);
    expect(new Set(versions)).toEqual(new Set([2]));
  });
});
