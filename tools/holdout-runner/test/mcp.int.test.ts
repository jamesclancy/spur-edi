import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startLocalServer } from '@spur/api/node-adapter';
import { buildApi } from '@spur/api/wiring';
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
import { apiKey, auditEvent } from '@spur/db/schema';
import type { LogSink } from '@spur/engine';
import { buildLocalRuntime, demoRouteInput, type LocalRuntime } from '@spur/worker/local';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {} from '../../../packages/db/test/global-setup.ts';
import { migratedDatabase, type TestDatabase } from '../../../packages/db/test/helpers.ts';
import { spurMcpManifest } from '../src/local/mcp-server.ts';
import { createLocalTarget } from '../src/local/target.ts';
import { localWorkerStarter } from '../src/local/worker.ts';
import { loadScenarios } from '../src/manifest.ts';
import { runScenario } from '../src/runner.ts';
import { tempRoot } from './helpers.ts';

// WP-837b test plan: one run of a sample set E manifest with `mcp` steps on the local stack: the
// API on a random port with the MCP server's persisted-document manifest, the WP-310 worker in
// this process on the memory adapter set, PostgreSQL from Testcontainers, and the real `spur-mcp`
// of apps/mcp started over stdio by the runner for each step.

const silent: LogSink = { info() {}, warn() {}, error() {} };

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
  demoRoot = await mkdtemp(join(tmpdir(), 'spur-holdout-mcp-'));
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
  // The MCP server sends persisted document ids only (WP-816), as scenarioStackEnv provides.
  api = buildApi(
    { ...env, PORT: '0', SPUR_MCP_PERSISTED_DOCUMENTS: spurMcpManifest() },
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
  if (demoRoot !== undefined) await rm(demoRoot, { recursive: true, force: true });
});

describe('WP-837b mcp steps on the local stack', () => {
  it('WP-837b AC1 AC2 AC3 AC6 a sample set E manifest of mcp steps passes against the real MCP server, with one audit entry per audited call and its keys revoked', async () => {
    const root = await tempRoot();
    const folder = join(root, 'sets', 'E', 'mcp-sample');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'bundle.zip'), await exportDemoBundle());
    const id = randomUUID();
    await writeFile(
      join(folder, 'scenario.json'),
      JSON.stringify({
        format: 2,
        set: 'E',
        tags: ['critical'],
        description: 'Synthetic: MCP tool calls by role.',
        bundle: 'bundle.zip',
        timeBudgetSeconds: 120,
        steps: [
          // AC1: a read tool as a viewer, audited once.
          {
            do: 'mcp',
            tool: 'search_documents',
            as: 'viewer',
            arguments: { kind: 'FILE' },
            expect: { fields: { hasNextPage: 'false' }, noPayload: true },
          },
          // AC2: the role refusal, and the refusal without elicitation support.
          {
            do: 'mcp',
            tool: 'retry_documents',
            as: 'viewer',
            arguments: { ids: [id] },
            elicitation: 'accept',
            expect: { error: 'FORBIDDEN' },
          },
          {
            do: 'mcp',
            tool: 'retry_documents',
            as: 'operator',
            arguments: { ids: [id] },
            expect: { error: 'FORBIDDEN' },
          },
          // AC3: with the tenant setting off, no payload reaches an operator.
          {
            do: 'mcp',
            tool: 'get_document_tree',
            arguments: { id },
            expect: { error: 'FORBIDDEN', noPayload: true },
          },
        ],
      }),
    );
    let tenantId = '';
    const local = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: localWorkerStarter({ env, db: app.db, log: silent, runtime }),
    });
    const [scenario] = await loadScenarios(root, 'E');
    const result = await runScenario(
      {
        async open(setup) {
          const session = await local.open(setup);
          tenantId = session.tenantId;
          return session;
        },
        close: () => local.close(),
      },
      scenario as never,
      { pollMs: 50 },
    );
    await local.close();
    expect(result).toMatchObject({ passed: true, symptoms: [] });

    // AC6: both keys made for the scenario's steps are revoked.
    const keys = (
      await withTenant(owner.db, tenantId, (tx) =>
        tx
          .select({ tenantId: apiKey.tenantId, name: apiKey.name, revokedAt: apiKey.revokedAt })
          .from(apiKey),
      )
    ).filter((k) => k.tenantId === tenantId && k.name.startsWith('Holdout runner MCP'));
    expect(keys).toHaveLength(2);
    expect(keys.every((k) => k.revokedAt !== null)).toBe(true);
    // AC1: the read call is the only call that reached the API (SPEC-Q-1107).
    const audit = (
      await withTenant(owner.db, tenantId, (tx) =>
        tx
          .select({
            tenantId: auditEvent.tenantId,
            action: auditEvent.action,
            after: auditEvent.after,
          })
          .from(auditEvent),
      )
    ).filter((a) => a.tenantId === tenantId && a.action === 'mcp.tool_call');
    expect(audit.map((a) => (a.after as { tool?: string }).tool)).toEqual(['search_documents']);
  });
});
