import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenSearchIndex, openSearchTransport } from '@spur/adapters-aws';
import {
  createDbClient,
  type DbClient,
  generateApiKeyFor,
  hashApiKey,
  SEED_IDS,
  seed,
  withTenant,
} from '@spur/db';
import { apiKey } from '@spur/db/schema';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { composeOpenSearch } from '../../../packages/adapters-aws/test/global-setup.ts';
import type {} from '../../../packages/db/test/global-setup.ts';
import { migratedDatabase } from '../../../packages/db/test/helpers.ts';
import { main } from '../src/cli.ts';
import { readRun } from '../src/commands.ts';
import { evaluate, renderReport } from '../src/report/report.ts';
import { parseIntakeSummary, parseQuerySummary } from '../src/report/summary.ts';
import { API_KEY, HTTP_IN, id, type LocalStack, startLocalStack } from './local-stack.ts';

// WP-608 AC1 and AC2: the load generator's http-in intake and console query mix against the local
// stack, briefly and at a low rate (the machine is shared; design-scale runs are staging's, Q-690).
// Q-844: the in-repo TypeScript load generator.

const cleanups: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'spur-nfr-int-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const END = '2026-12-26T00:00:00.000Z';
const realIo = () => ({
  env: {},
  out: () => undefined,
  err: () => undefined,
  now: () => performance.now(),
  wallClock: () => new Date(Date.now()),
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
});

describe('http-in intake against the local stack (AC1, NFR-01 and NFR-02 harness)', () => {
  it('AC1 NFR-01 NFR-02 constant-rate http-in intake runs 30 s at a low rate, every file is received and sent, and the report parses its summary', async () => {
    const root = await tempDir();
    const tenantId = id(0xa1);
    const outFolder = join(root, 'out');
    const stack: LocalStack = await startLocalStack({ root, tenants: [{ tenantId, outFolder }] });
    cleanups.push(() => stack.close());
    const from = new Date(Date.now() - 60_000).toISOString();

    const summaryFile = join(root, 'steady.json');
    const code = await main(
      [
        '--channel',
        'http',
        '--url',
        `${stack.base}/inbound/${tenantId}/${HTTP_IN}`,
        '--api-key',
        API_KEY,
        '--rate',
        '2',
        '--duration',
        '30',
        '--seed',
        'ac1',
        '--summary',
        summaryFile,
      ],
      realIo(),
    );
    expect(code).toBe(0);
    const summary = parseIntakeSummary(JSON.parse(await readFile(summaryFile, 'utf8')), 'steady');
    const accepted = summary.filesSent;
    expect(accepted).toBe(60);
    expect(summary.errors).toBe(0);
    expect(summary.elapsedSeconds).toBeGreaterThanOrEqual(30);

    const stores = { search: stack.adapters.search, tracking: stack.adapters.tracking };
    const window = { from, to: new Date(Date.now() + 60_000).toISOString() };
    const result = await vi.waitFor(
      async () => {
        const l = await readRun(stores, tenantId, { window, drainMs: 0 });
        // Kinds, stages, statuses and error codes only, shown if the wait times out.
        const page = await stores.search.query(
          tenantId,
          { ...window, includeChunks: true },
          { first: 500 },
        );
        const states = new Map<string, number>();
        for (const a of page.items) {
          const k = [a.kind, a.direction, a.stage, a.status, a.error?.code].join('/');
          states.set(k, (states.get(k) ?? 0) + 1);
        }
        expect(l, JSON.stringify([...states])).toMatchObject({
          inboundFiles: accepted,
          sentFiles: accepted,
          missing: 0,
          // Every outbound file has its SENT event (SPEC-Q-840).
          sentEventMissing: 0,
        });
        return l;
      },
      { timeout: 120_000, interval: 500 },
    );
    expect(await readdir(outFolder)).toHaveLength(accepted);

    const input = {
      target: 'local' as const,
      machine: 'test runner',
      generatedAt: END,
      runs: { steady: { window, lineage: result }, burst: { window, lineage: result } },
      dlq: stack.dlqCounts(),
      load: { steady: summary, burst: summary },
    };
    expect(input.dlq).toEqual({ ingest: 0, process: 0, flush: 0, deliver: 0 });
    const nfrs = Object.fromEntries(evaluate(input).map((r) => [r.id, r]));
    // A 30 s local run is a harness check, not the 24 h or 15 min profile.
    expect(nfrs['NFR-01']?.verdict).toBe('fail');
    expect(nfrs['NFR-02']?.notes).not.toMatch(/not sent|not found|DLQ/);
    expect(nfrs['NFR-03']?.values?.steadyCount).toBe(accepted);
    expect(nfrs['NFR-03']?.values?.burstCount).toBe(accepted);
    expect(renderReport(input)).toContain('not G6 evidence');
  });
});

describe('console queries against a seeded index (AC2, NFR-04 harness)', () => {
  let opensearch: StartedTestContainer | undefined;
  let owner: DbClient | undefined;
  let app: DbClient | undefined;
  afterAll(async () => {
    await owner?.close();
    await app?.close();
    await opensearch?.stop();
  });

  it('AC2 NFR-04 the seeder writes a deterministic set to local OpenSearch and the console query mix reports p95', async () => {
    const { image, environment } = composeOpenSearch();
    opensearch = await new GenericContainer(image)
      .withEnvironment(environment)
      .withExposedPorts(9200)
      .withWaitStrategy(Wait.forHttp('/_cluster/health?wait_for_status=yellow', 9200))
      .withStartupTimeout(240_000)
      .start();
    const node = `http://${opensearch.getHost()}:${opensearch.getMappedPort(9200)}`;

    const database = await migratedDatabase();
    const pg = (c: typeof database.app) => ({
      host: c.host,
      port: c.port,
      database: c.database,
      user: c.user,
      password: c.password,
    });
    owner = createDbClient(pg(database.owner));
    app = createDbClient(pg(database.app));
    await seed(owner.db);
    const tenantId = SEED_IDS.tenants.acme;
    const keyId = randomUUID();
    const key = generateApiKeyFor(keyId);
    await withTenant(owner.db, tenantId, (tx) =>
      tx.insert(apiKey).values({
        id: keyId,
        tenantId,
        name: 'load',
        scopes: ['viewer'],
        createdBy: SEED_IDS.users.admin,
        keyHash: hashApiKey(key),
      }),
    );

    // Seeding twice with one seed leaves the same 2,000 documents (deterministic ids).
    const seedArgs = ['seed-index', '--tenant-ids', tenantId, '--docs', '2000', '--seed', 'ac2'];
    const out: string[] = [];
    const io = {
      env: { SPUR_OPENSEARCH_URL: node },
      out: (t: string) => out.push(t),
      err: (t: string) => out.push(t),
      now: () => 0,
      wallClock: () => new Date(END),
      sleep: async () => undefined,
    };
    expect(await main([...seedArgs, '--end', END], io)).toBe(0);
    expect(await main([...seedArgs, '--end', END], io)).toBe(0);
    expect(out.join('')).toContain('seeded 2000 documents for 1 tenants over 90 days');
    const transport = openSearchTransport(node);
    await transport.request({ method: 'POST', path: '/artifacts-*/_refresh' });
    const search = new OpenSearchIndex({ transport });
    const total = await search.query(
      tenantId,
      { from: '2026-09-01T00:00:00.000Z', to: END, includeChunks: true },
      { first: 1 },
    );
    expect(total.totalCount).toBe(2000);

    const documents = {
      ArtifactList:
        'query ArtifactList($filter: ArtifactFilter!, $first: Int, $after: String) { artifacts(filter: $filter, first: $first, after: $after) { pageInfo { hasNextPage endCursor } edges { node { id kind direction status createdAt } } } }',
      PaletteArtifacts:
        'query PaletteArtifacts($q: String!, $from: DateTime!, $to: DateTime!) { byRef: artifacts(filter: { businessRef: $q, from: $from, to: $to }, first: 5) { edges { node { id } } } byFile: artifacts(filter: { filename: $q, from: $from, to: $to }, first: 5) { edges { node { id } } } }',
      Dashboard:
        'query Dashboard($from: DateTime!, $to: DateTime!, $bucket: StatsBucket!) { stats(from: $from, to: $to, bucket: $bucket) { totals { filesReceived filesSent errors } } }',
    };
    const manifest = Object.fromEntries(
      Object.values(documents).map((text) => [
        `sha256:${createHash('sha256').update(text).digest('hex')}`,
        text,
      ]),
    );
    const root = await tempDir();
    const manifestPath = join(root, 'persisted-documents.json');
    await writeFile(manifestPath, JSON.stringify(manifest));
    const c = database.app;
    const url = `postgres://${c.user}:${encodeURIComponent(String(c.password))}@${c.host}:${c.port}/${c.database}`;
    const stack = await startLocalStack({
      root,
      tenants: [],
      watched: [tenantId],
      databaseUrl: url,
      search,
      env: { SPUR_PERSISTED_DOCUMENTS: manifestPath },
    });
    cleanups.push(() => stack.close());

    const queriesFile = join(root, 'queries.json');
    const queriesCode = await main(
      [
        'queries',
        '--url',
        `${stack.base}/graphql`,
        '--api-key',
        key,
        '--manifest',
        manifestPath,
        '--rate',
        '4',
        '--duration',
        '15',
        '--end',
        END,
        '--summary',
        queriesFile,
      ],
      realIo(),
    );
    const summary = parseQuerySummary(JSON.parse(await readFile(queriesFile, 'utf8')), 'queries');
    // Every query answered without errors, through persisted documents only.
    expect(summary).toMatchObject({ requests: 60, errors: 0 });
    expect(queriesCode).toBe(0);
    const nfr04 = evaluate({
      target: 'local',
      machine: 'test runner',
      generatedAt: END,
      load: { queries: summary },
    }).find((r) => r.id === 'NFR-04');
    expect(nfr04?.values?.list).toBeGreaterThan(0);
    expect(nfr04?.values?.search).toBeGreaterThan(0);
    expect(nfr04?.measured).toMatch(/list p95 [\d.]+ ms, search p95 [\d.]+ ms/);
  });
});
