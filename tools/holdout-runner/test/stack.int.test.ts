import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {} from '../../../packages/db/test/global-setup.ts';
import { migratedDatabase, type TestDatabase } from '../../../packages/db/test/helpers.ts';
import { main } from '../src/cli.ts';
import { createLocalTarget } from '../src/local/target.ts';
import { localWorkerStarter } from '../src/local/worker.ts';
import type { Target } from '../src/target.ts';
import { tempRoot } from './helpers.ts';

// WP-314 AC1, AC4 to AC6: the synthetic set of test/fixtures/synthetic (the dev seed's demo route:
// the sample grammars and the section 10 mapping, exported as a WP-522 bundle) run by the CLI
// against the local stack: the API on a random port and the WP-310 worker, both in this process
// on one memory adapter set (`pnpm dev:lite`), with PostgreSQL from Testcontainers.

const silent: LogSink = { info() {}, warn() {}, error() {} };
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

/** Exports acme's configuration (the demo route) through the API, as an admin would. */
async function exportDemoBundle(): Promise<Uint8Array> {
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
  const id = body.data.exportConfig.bundle.id;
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
