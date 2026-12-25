import { randomUUID } from 'node:crypto';
import {
  bootstrapSearchIndex,
  bootstrapTrackingTable,
  createDynamoTrackingStore,
  createLocalDynamoClient,
  OpenSearchIndex,
  openSearchTransport,
  parseLocalStackEnv,
} from '@spur/adapters-aws';
import {
  MemoryBlobStore,
  MemoryConfigSnapshots,
  MemoryJobQueue,
  MemorySecretStore,
  TestClock,
} from '@spur/adapters-local';
import { createRunFunctions, type EngineAdapters } from '@spur/engine';
import {
  createContext,
  createMockSources,
  createMockWorld,
  type Principal,
  schema,
} from '@spur/graphql';
import type { Artifact, ScriptRuntime, SearchIndex, TrackingStore } from '@spur/ports';
import { toIndexDoc } from '@spur/search';
import { graphql } from 'graphql';
import { beforeAll, describe, expect, inject, it } from 'vitest';
import { apiChannelRegistry } from '../src/channel-registry.ts';
import {
  engineActionsSource,
  searchStatsSource,
  trackingRunsSource,
} from '../src/sources/monitoring.ts';
import { offlineChannelClients } from './fakes.ts';

// WP-504b AC8 (integration): WP-504 AC1, AC2, AC4 and AC13 and a retryArtifacts round trip through
// GraphQL over DynamoDB Local and OpenSearch, each on a random host port (section 17).

const env = inject('env');
const WINDOW = 'from: "2026-12-21T00:00:00Z", to: "2026-12-22T00:00:00Z"';
const START = '2026-12-21T08:00:00.000Z';
const USER = '01940000-0000-7000-8000-000000000101';

let tracking: TrackingStore;
let search: SearchIndex;
const clock = new TestClock(START);

beforeAll(async () => {
  const local = parseLocalStackEnv({
    SPUR_DYNAMODB_ENDPOINT: env.dynamoEndpoint,
    SPUR_AWS_REGION: 'local',
  });
  const tableName = `spur-api-${randomUUID()}`;
  await bootstrapTrackingTable(createLocalDynamoClient(local), tableName);
  tracking = createDynamoTrackingStore({
    tableName,
    clientConfig: {
      endpoint: env.dynamoEndpoint,
      region: 'local',
      // DynamoDB Local accepts any credentials; these are placeholders, not secrets.
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    },
    clock,
  });
  const transport = openSearchTransport(env.opensearchUrl);
  await bootstrapSearchIndex(transport, { replicas: 0 });
  search = new OpenSearchIndex({ transport, refresh: true });
});

// biome-ignore lint/suspicious/noExplicitAny: results are read dynamically per operation
type Result = any;

async function gql(tenantId: string, source: string): Promise<Result> {
  const principal: Principal = { kind: 'user', userId: USER, tenantId, role: 'operator' };
  const blobs = new MemoryBlobStore({ clock });
  const adapters: EngineAdapters = {
    tracking,
    blobs,
    queue: new MemoryJobQueue({ clock }),
    configSnapshots: new MemoryConfigSnapshots(),
    secrets: new MemorySecretStore(),
    clock,
    // The run functions never run a mapping.
    scripts: {} as ScriptRuntime,
  };
  const deps = {
    adapters,
    channels: apiChannelRegistry({
      ...offlineChannelClients,
      clock,
      localdir: true,
      destinations: { enforce: false, allowedNetworks: [] },
    }),
    log: { info() {}, warn() {}, error() {} },
    metrics: () => {},
  };
  const world = createMockWorld();
  const contextValue = createContext({
    principal,
    clock,
    world,
    sources: {
      ...createMockSources(world, tenantId, clock),
      runs: trackingRunsSource({ tracking, search, blobs }, tenantId),
      stats: searchStatsSource(search, tenantId),
      actions: engineActionsSource({ ...deps, runs: createRunFunctions(deps) }, principal),
    },
  });
  return graphql({ schema, source, contextValue });
}

async function fileIn(tenantId: string, status: 'queued' | 'ok' | 'error'): Promise<Artifact> {
  const run = await tracking.createRun(tenantId, {
    id: randomUUID(),
    trigger: 'schedule',
    startedAt: START,
  });
  const file = await tracking.createArtifact(tenantId, {
    id: randomUUID(),
    kind: 'file',
    direction: 'in',
    stage: 'received',
    runId: run.id,
    filename: 'orders.edi',
  });
  if (status === 'queued') return file;
  const leased = (await tracking.takeLease(
    tenantId,
    file.id,
    { stage: 'received' },
    60,
  )) as Artifact;
  await tracking.completeStage(tenantId, file.id, {
    status,
    expectVersion: leased.version,
    ...(status === 'error' ? { error: { code: 'PARSE_SYNTAX', message: 'Bad segment' } } : {}),
  });
  return (await tracking.getArtifact(tenantId, file.id)) as Artifact;
}

describe('WP-504b AC8 monitoring over DynamoDB Local and OpenSearch', () => {
  it('REQ-API-011 REQ-SRCH-002 WP-504 AC1 ArtifactFilter narrows artifacts in OpenSearch, per tenant', async () => {
    const a = randomUUID();
    const b = randomUUID();
    const hit = await fileIn(a, 'error');
    const miss = await fileIn(a, 'ok');
    const other = await fileIn(b, 'error');
    await search.upsert([hit, miss, other].map(toIndexDoc));
    const result = await gql(
      a,
      `{ artifacts(filter: { status: [ERROR], ${WINDOW} }) { edges { node { id } } } }`,
    );
    expect(result.errors).toBeUndefined();
    expect(result.data.artifacts.edges).toEqual([{ node: { id: hit.id } }]);
  });

  it('REQ-TRK-005 WP-504 AC2 artifact(id) reads DynamoDB while artifacts still shows the indexed status', async () => {
    const tenant = randomUUID();
    const file = await fileIn(tenant, 'queued');
    await search.upsert([toIndexDoc(file)]);
    const leased = (await tracking.takeLease(
      tenant,
      file.id,
      { stage: 'received' },
      60,
    )) as Artifact;
    await tracking.completeStage(tenant, file.id, { status: 'ok', expectVersion: leased.version });
    const result = await gql(
      tenant,
      `{ artifact(id: "${file.id}") { status }
         artifacts(filter: { ${WINDOW} }) { edges { node { id status } } } }`,
    );
    expect(result.errors).toBeUndefined();
    expect(result.data.artifact.status).toBe('OK');
    expect(result.data.artifacts.edges).toEqual([{ node: { id: file.id, status: 'QUEUED' } }]);
  });

  it('CR-001 CR-033 WP-504 AC4 stats totals match the seeded OpenSearch documents', async () => {
    const tenant = randomUUID();
    const docs = [
      await fileIn(tenant, 'ok'),
      await fileIn(tenant, 'error'),
      await fileIn(tenant, 'error'),
    ];
    await search.upsert(docs.map(toIndexDoc));
    const result = await gql(
      tenant,
      `{ stats(${WINDOW}, bucket: HOUR) {
        totals { filesReceived documents filesSent errors ackOverdue }
        series { at filesReceived errors } errorsByCode { key count } } }`,
    );
    expect(result.errors).toBeUndefined();
    expect(result.data.stats.totals).toEqual({
      filesReceived: 3,
      documents: 0,
      filesSent: 0,
      errors: 2,
      ackOverdue: 0,
    });
    // OpenSearch zero-fills every hourly bucket in the window: 24 buckets, only 08:00 counted.
    const series = result.data.stats.series as {
      at: string;
      filesReceived: number;
      errors: number;
    }[];
    expect(series).toHaveLength(24);
    expect(series.find((b) => b.at === START)).toEqual({ at: START, filesReceived: 3, errors: 2 });
    for (const b of series.filter((s) => s.at !== START)) {
      expect(b).toEqual({ at: b.at, filesReceived: 0, errors: 0 });
    }
    expect(result.data.stats.errorsByCode).toEqual([{ key: 'PARSE_SYNTAX', count: 2 }]);
  });

  it('REQ-SEC-001 WP-504 AC13 runs filters by trigger, status and window, newest first, paged, per tenant', async () => {
    const tenant = randomUUID();
    const other = randomUUID();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const run = await tracking.createRun(tenant, {
        id: randomUUID(),
        trigger: 'manual',
        startedAt: `2026-12-21T0${i + 1}:00:00.000Z`,
      });
      ids.push(run.id);
    }
    await tracking.createRun(tenant, {
      id: randomUUID(),
      trigger: 'schedule',
      startedAt: '2026-12-21T05:00:00.000Z',
    });
    await tracking.createRun(other, {
      id: randomUUID(),
      trigger: 'manual',
      startedAt: '2026-12-21T06:00:00.000Z',
    });
    const page = (after: string) =>
      gql(
        tenant,
        `{ runs(filter: { trigger: [MANUAL], status: [RUNNING], ${WINDOW} }, first: 2${after}) {
          edges { node { id } } pageInfo { hasNextPage endCursor } } }`,
      );
    const first = await page('');
    expect(first.errors).toBeUndefined();
    const got = first.data.runs.edges.map((e: { node: { id: string } }) => e.node.id);
    expect(got).toEqual([ids[2], ids[1]]);
    expect(first.data.runs.pageInfo.hasNextPage).toBe(true);
    const second = await page(`, after: "${first.data.runs.pageInfo.endCursor}"`);
    expect(second.data.runs.edges.map((e: { node: { id: string } }) => e.node.id)).toEqual([
      ids[0],
    ]);
    expect(second.data.runs.pageInfo.hasNextPage).toBe(false);
  });

  it('REQ-API-009 WP-504 AC5 retryArtifacts round trip: RETRY run at once, artifact queued, run listed', async () => {
    const tenant = randomUUID();
    const failed = await fileIn(tenant, 'error');
    const ok = await fileIn(tenant, 'ok');
    const result = await gql(
      tenant,
      `mutation { retryArtifacts(ids: ["${failed.id}", "${ok.id}"]) {
        run { id trigger status } errors { field code } } }`,
    );
    expect(result.errors).toBeUndefined();
    const { run, errors } = result.data.retryArtifacts;
    expect(run).toMatchObject({ trigger: 'RETRY', status: 'RUNNING' });
    expect(errors).toEqual([{ field: ['ids', '1'], code: 'ILLEGAL_TRANSITION' }]);
    const read = await gql(
      tenant,
      `{ artifact(id: "${failed.id}") { status stage run { id } }
         other: artifact(id: "${ok.id}") { status }
         runs(filter: { trigger: [RETRY] }) { edges { node { id counts { pending } } } } }`,
    );
    expect(read.errors).toBeUndefined();
    expect(read.data.artifact).toEqual({
      status: 'QUEUED',
      stage: 'RECEIVED',
      run: { id: run.id },
    });
    expect(read.data.other.status).toBe('OK');
    expect(read.data.runs.edges).toEqual([{ node: { id: run.id, counts: { pending: 1 } } }]);
  });
});
