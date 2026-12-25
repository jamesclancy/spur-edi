import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  type DemoGrammar,
  generateApiKeyFor,
  hashApiKey,
  SEED_IDS,
  seed,
  seedDemoRoute,
  withTenant,
} from '@spur/db';
import { apiKey } from '@spur/db/schema';
import type { LogSink } from '@spur/engine';
import { parseGrammar } from '@spur/grammar';
import { startSimulatorService } from '@spur/partner-simulator/src/service.ts';
import { WebhookInbox } from '@spur/partner-simulator/src/webhook.ts';
import { compileMapping } from '@spur/script-runtime';
import { buildLocalRuntime, type LocalRuntime } from '@spur/worker/local';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {} from '../../../packages/db/test/global-setup.ts';
import {
  migratedDatabase,
  type TestDatabase,
  withClient,
} from '../../../packages/db/test/helpers.ts';
import { main } from '../src/cli.ts';
import { createLocalTarget } from '../src/local/target.ts';
import { httpTwinDrivers } from '../src/local/twins/http.ts';
import { defaultTwinDrivers } from '../src/local/twins/index.ts';
import { localWorkerStarter } from '../src/local/worker.ts';
import { tempRoot } from './helpers.ts';

// WP-314d AC1 and AC2: FlatFile Inc's shape (section 17 "Digital twins"): a CSV order posted to an
// `http-in` channel and a JSON confirmation sent by webhook to an `http-out` channel whose URL is
// under the partner simulator's capture area. The dev seed's demo route, seeded on a fresh
// database with the sample CSV and JSON grammars and a CSV-to-JSON mapping, runs on the local
// stack (the API with its inbound route and the WP-310 worker in this process on one
// `pnpm dev:lite` adapter set, PostgreSQL from Testcontainers) and the partner simulator's
// service, the code of the compose `partner-simulator` image, on a random port.

const silent: LogSink = { info() {}, warn() {}, error() {} };

const API_KEY = `holdout-int-api-key-${randomUUID()}`;
const HMAC_KEY = `holdout-int-hmac-key-${randomUUID()}`;
const ORDER_NUMBER = 'PO-HTTP-7';
const CSV = `HDR,${ORDER_NUMBER},20261221,ACME Buyer|Springfield\nLIN,1,WIDGET-9,4,12.50\nLIN,2,GADGET-3,2,7.25\n`;
const CONFIRMATION = JSON.stringify({
  header: { orderNumber: ORDER_NUMBER, orderDate: '2026-12-21', buyer: { id: 'ACME Buyer' } },
  lines: [
    { lineNumber: 1, item: 'WIDGET-9', quantity: 4 },
    { lineNumber: 2, item: 'GADGET-3', quantity: 2 },
  ],
});

/** CSV acme_order_v1 to JSON acme_order_v1: one confirmation per order file. */
const MAPPING = `import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const order = inn.all('ORDER')[0];
    const hdr = order?.one('HDR');
    if (!order || !hdr) return ctx.fail('NO_ORDER', 'the file has no order');
    const out = ctx.newDoc();
    const po = hdr.get('orderNumber') ?? '';
    ctx.setBusinessRef(po);
    out.set('header', {
      orderNumber: po,
      orderDate: ctx.fmt.date(hdr.get('orderDate'), 'CCYYMMDD', 'ISO'),
      buyer: { id: hdr.get('buyer.name') },
    });
    for (const lin of order.all('LIN')) {
      out.add('lines').add('line', {
        lineNumber: lin.get('lineNumber'),
        item: lin.get('item'),
        quantity: lin.get('quantity'),
      });
    }
    return out;
  },
});
`;

async function sampleGrammar(path: string): Promise<DemoGrammar> {
  const text = await readFile(
    new URL(import.meta.resolve(`@spur/grammar-packs/samples/${path}`)),
    'utf8',
  );
  const doc = parseGrammar(text, path.endsWith('.json') ? 'json' : 'yaml');
  return {
    editype: doc.editype,
    messageType: doc.messageType,
    version: doc.version,
    body: doc as unknown as Record<string, unknown>,
  };
}

let database: TestDatabase;
let owner: DbClient;
let app: DbClient;
let runtime: LocalRuntime;
let api: ReturnType<typeof buildApi>;
let apiServer: Server;
let blobServer: Server;
let simulator: { url: string; close(): Promise<void> };
let apiUrl: string;
let root: string;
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

/** Moves acme's demo channels onto the http twins and exports the configuration as a bundle. */
async function httpBundle(
  auth: 'apiKey' | 'hmac',
  capturePath: string,
  inSettings: Record<string, unknown> = {},
): Promise<Uint8Array> {
  const upsert = `mutation HoldoutTwin($input: ChannelInput!) {
    upsertChannel(input: $input) { channel { id } errors { code field } }
  }`;
  for (const [id, code, direction, type, settings] of [
    [DEMO_IDS.channels.in, 'demo-in', 'IN', 'http-in', { auth, ...inSettings }],
    [
      DEMO_IDS.channels.out,
      'demo-out',
      'OUT',
      'http-out',
      { url: `${simulator.url}${capturePath}`, method: 'POST', contentType: 'application/json' },
    ],
  ] as const) {
    const data = await asAcme<{ upsertChannel: { errors: unknown[] } }>(upsert, {
      input: { id, code, name: code, direction, type, settings },
    });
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

async function writeHttpScenario(
  scenarios: string,
  name: string,
  bundle: Uint8Array,
  secret: Record<string, string>,
): Promise<void> {
  const folder = join(scenarios, 'sets', 'B', name);
  await mkdir(join(folder, 'inbound'), { recursive: true });
  await mkdir(join(folder, 'expected'), { recursive: true });
  await writeFile(join(folder, 'bundle.zip'), bundle);
  await writeFile(join(folder, 'inbound', 'orders.csv'), CSV);
  await writeFile(join(folder, 'expected', 'confirmation.json'), CONFIRMATION);
  await writeFile(
    join(folder, 'scenario.json'),
    JSON.stringify({
      format: 1,
      set: 'B',
      tags: ['critical'],
      description: 'Synthetic: a CSV order posted to http-in is confirmed as JSON by webhook.',
      bundle: 'bundle.zip',
      secrets: { 'demo-in': secret },
      inbound: [{ channel: 'demo-in', file: 'inbound/orders.csv' }],
      expect: {
        outbound: [
          {
            channel: 'demo-out',
            name: '*',
            file: 'expected/confirmation.json',
            compare: 'semantic',
          },
        ],
        artifacts: [
          { match: { kind: 'file', direction: 'in', filename: 'orders.csv' }, status: 'ok' },
        ],
      },
      timeBudgetSeconds: 60,
    }),
  );
}

beforeAll(async () => {
  database = await migratedDatabase();
  owner = createDbClient(pgConfig(database.owner));
  app = createDbClient(pgConfig(database.app));
  await seed(owner.db);
  root = await mkdtemp(join(tmpdir(), 'spur-holdout-http-'));
  const compiled = await compileMapping({ entry: { path: 'mapping.ts', source: MAPPING } });
  if (!compiled.ok) throw new Error(`mapping: ${JSON.stringify(compiled.diagnostics)}`);
  // The demo route with CSV in and JSON out; its channels are moved onto the twins per bundle.
  await seedDemoRoute(app.db, {
    inboundFolder: join(root, 'in'),
    outboundFolder: join(root, 'out'),
    grammars: {
      orders: await sampleGrammar('csv/acme_order_v1.sample.yaml'),
      order: await sampleGrammar('json/acme_order_v1.sample.json'),
    },
    mapping: {
      source: MAPPING,
      compiledJs: compiled.compiledJs,
      sourceMap: compiled.sourceMap,
      sdkVersion: compiled.sdkVersion,
      sourceHash: compiled.sourceHash,
    },
  });

  // A CSV leg names its message type: nothing in a CSV file says which it is.
  await withClient(pgConfig(database.owner), async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [SEED_IDS.tenants.acme]);
    const updated = await c.query(
      "UPDATE route_inbound SET message_type = 'acme_order_v1' WHERE id = $1",
      [DEMO_IDS.inboundLeg],
    );
    await c.query('COMMIT');
    expect(updated.rowCount).toBe(1);
  });

  const blobs = await startBlobServer();
  blobServer = blobs.server;
  env = {
    SPUR_RUNTIME: 'memory',
    SPUR_DATABASE_URL: url(database.app),
    SPUR_BLOB_DIR: join(root, 'blobs'),
    SPUR_PRESIGN_BASE_URL: blobs.base,
    SPUR_QUEUE_POLL_MS: '5',
    SPUR_QUEUE_VISIBILITY_SECONDS: '1',
  };
  runtime = await buildLocalRuntime('memory', env, { logger: silent });
  api = buildApi({ ...env, PORT: '0' }, silent, runtime.adapters);
  apiServer = await startLocalServer({
    graphql: api.yoga,
    inbound: api.inbound,
    port: 0,
    host: '127.0.0.1',
  });
  apiUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}/graphql`;
  const service = await startSimulatorService({
    host: '127.0.0.1',
    port: 0,
    personas: [],
    webhooks: new WebhookInbox(),
    context: () => {
      throw new Error('no persona runs in this test');
    },
  });
  simulator = { url: `http://127.0.0.1:${service.port}`, close: () => service.close() };
});

afterAll(async () => {
  apiServer?.close();
  blobServer?.close();
  await simulator?.close();
  await api?.close();
  await runtime?.close();
  await owner?.close();
  await app?.close();
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

describe('WP-314d holdout runner on the http-in and http-out twins', () => {
  it('REQ-CH-008 REQ-CH-009 REQ-SEC-006 AC1 AC2 CSV orders posted to http-in with API key and with HMAC auth are confirmed as JSON on the simulator capture area', async () => {
    const scenarios = await tempRoot();
    await writeHttpScenario(
      scenarios,
      'flatfile-api-key',
      await httpBundle('apiKey', '/capture/holdout/api-key/confirm'),
      { apiKey: API_KEY },
    );
    await writeHttpScenario(
      scenarios,
      'flatfile-hmac',
      await httpBundle('hmac', '/capture/holdout/hmac/confirm'),
      { hmacKey: HMAC_KEY },
    );

    const target = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: localWorkerStarter({ env, db: app.db, log: silent, runtime }),
      twins: { ...defaultTwinDrivers, ...httpTwinDrivers({ twinUrl: simulator.url }) },
    });
    const out: string[] = [];
    const reportFile = join(await tempRoot(), 'report.json');
    const code = await main(
      ['run', '--scenarios', scenarios, '--set', 'B', '--report', reportFile],
      {
        env: {},
        out: (t) => out.push(t),
        err: (t) => out.push(t),
        target: async () => target,
      },
    );
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    expect(report.sets[0]).toMatchObject({ set: 'B', total: 2, passed: 2, failures: [] });
    expect(code).toBe(0);
    // AC5: no secret, signature, twin address or payload in the output.
    const printed = out.join('') + JSON.stringify(report);
    for (const leak of [API_KEY, HMAC_KEY, 'sha256=', ORDER_NUMBER, simulator.url, '/capture/']) {
      expect(printed).not.toContain(leak);
    }
    // The twins were emptied after the scenarios.
    const left = await fetch(`${simulator.url}/_captures?prefix=/capture/`);
    expect(((await left.json()) as { captures: unknown[] }).captures).toEqual([]);
  });
});

describe('WP-314i http drop options and request checks on the local API', () => {
  it('REQ-CH-008 REQ-CH-009 REQ-SEC-006 AC1 AC2 AC3 AC4 AC5 AC6 refused logins, a refused content type, an idempotent repeat and a conflict, a drop capture and the http-out method and header checks pass', async () => {
    const scenarios = await tempRoot();
    const folder = join(scenarios, 'sets', 'B', 'flatfile-http-steps');
    await mkdir(join(folder, 'inbound'), { recursive: true });
    await mkdir(join(folder, 'expected'), { recursive: true });
    await writeFile(
      join(folder, 'bundle.zip'),
      await httpBundle('hmac', '/capture/holdout/steps/confirm', {
        allowedContentTypes: ['text/csv'],
      }),
    );
    await writeFile(join(folder, 'inbound', 'orders.csv'), CSV);
    await writeFile(join(folder, 'inbound', 'other.csv'), CSV.replace('LIN,2', 'LIN,3'));
    await writeFile(join(folder, 'expected', 'confirmation.json'), CONFIRMATION);
    const idempotencyKey = `holdout-int-key-${randomUUID()}`;
    const drop = (http: Record<string, unknown>, file = 'inbound/orders.csv', id?: string) => ({
      do: 'drop',
      ...(id === undefined ? {} : { id }),
      channel: 'demo-in',
      file,
      http,
    });
    await writeFile(
      join(folder, 'scenario.json'),
      JSON.stringify({
        format: 2,
        set: 'B',
        tags: ['critical'],
        description: 'Synthetic: http-in drops with chosen credentials and headers.',
        bundle: 'bundle.zip',
        secrets: { 'demo-in': { hmacKey: HMAC_KEY } },
        steps: [
          drop({ auth: 'none', expectStatus: 401 }),
          drop({ auth: 'wrong', expectStatus: 401 }),
          drop({ headers: { 'Content-Type': 'application/xml' }, expectStatus: 415 }),
          drop({ idempotencyKey }, 'inbound/orders.csv', 'first'),
          drop({ idempotencyKey, sameArtifactAs: 'first' }),
          drop({ idempotencyKey, expectStatus: 409 }, 'inbound/other.csv'),
          { do: 'capture', name: 'first-id', from: { drop: 'first', field: 'artifactId' } },
        ],
        expect: {
          outbound: [
            {
              channel: 'demo-out',
              name: '*',
              file: 'expected/confirmation.json',
              compare: 'semantic',
              http: { method: 'POST', headers: { 'Content-Type': 'application/json*' } },
            },
          ],
          artifacts: [
            { match: { kind: 'file', direction: 'in' }, count: 1 },
            { match: { kind: 'file', direction: 'in', filename: 'orders.csv' }, status: 'ok' },
            // AC5, Q-550: the captured artifactId names the drop's own artifact on the real stack.
            {
              match: { id: '{{capture:first-id}}', kind: 'file', filename: 'orders.csv' },
              count: 1,
              status: 'ok',
            },
            { match: { id: '{{capture:first-id}}', direction: 'out' }, count: 0 },
          ],
        },
        timeBudgetSeconds: 60,
      }),
    );

    const target = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: localWorkerStarter({ env, db: app.db, log: silent, runtime }),
      twins: { ...defaultTwinDrivers, ...httpTwinDrivers({ twinUrl: simulator.url }) },
    });
    const out: string[] = [];
    const reportFile = join(await tempRoot(), 'report.json');
    const code = await main(
      ['run', '--scenarios', scenarios, '--set', 'B', '--report', reportFile],
      {
        env: {},
        out: (t) => out.push(t),
        err: (t) => out.push(t),
        target: async () => target,
      },
    );
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    expect(report.sets[0]).toMatchObject({ set: 'B', total: 1, passed: 1, failures: [] });
    expect(code).toBe(0);
    // AC6: no key, signature, header value or payload in the output.
    const printed = out.join('') + JSON.stringify(report);
    for (const leak of [HMAC_KEY, idempotencyKey, 'sha256=', 'application/xml', ORDER_NUMBER]) {
      expect(printed).not.toContain(leak);
    }
  });
});
