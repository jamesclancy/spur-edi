import { randomUUID } from 'node:crypto';
import { zstdCompressSync } from 'node:zlib';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemorySearchIndex,
  TestClock,
} from '@spur/adapters-local';
import type { Role } from '@spur/domain';
import {
  type AuditRow,
  createContext,
  createMockSources,
  createMockWorld,
  type Principal,
  schema,
} from '@spur/graphql';
import type { Artifact, NewArtifact, SearchIndex, TrackingStore } from '@spur/ports';
import { toIndexDoc } from '@spur/search';
import { graphql } from 'graphql';
import { beforeEach, describe, expect, it } from 'vitest';
import { searchStatsSource, trackingRunsSource } from '../src/sources/monitoring.ts';

// WP-504 read side: the resolvers over the real sources, on the memory tracking store, memory
// search index and memory blob store (AC1 to AC4, AC8, AC9, AC11, AC13).

const A = '01940000-0000-7000-8000-00000000000a';
const B = '01940000-0000-7000-8000-00000000000b';
const START = '2026-12-21T08:00:00.000Z';
const WINDOW = 'from: "2026-12-21T00:00:00Z", to: "2026-12-22T00:00:00Z"';

/** Records the tenant id of every store call, to prove it always comes from the principal. */
function tenantSpy<T extends object>(target: T, seen: string[]): T {
  return new Proxy(target, {
    get(t, prop, receiver) {
      const value = Reflect.get(t, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        seen.push(String(args[0]));
        return value.apply(t, args);
      };
    },
  });
}

let clock: TestClock;
let tracking: TrackingStore;
let search: SearchIndex;
let blobs: MemoryBlobStore;
let gets: { key: string; range?: { offset: number; length: number } }[];
let presigned: { key: string; ttl: number }[];
let audits: AuditRow[];
let tenantsSeen: string[];

beforeEach(() => {
  clock = new TestClock(START);
  tracking = createMemoryTrackingStore({ clock });
  search = new MemorySearchIndex();
  blobs = new MemoryBlobStore({ clock });
  gets = [];
  presigned = [];
  audits = [];
  tenantsSeen = [];
});

function principal(tenantId: string, role: Role): Principal {
  return { kind: 'user', userId: '01940000-0000-7000-8000-000000000101', tenantId, role };
}

// biome-ignore lint/suspicious/noExplicitAny: results are read dynamically per operation
async function gql(source: string, tenantId = A, role: Role = 'operator'): Promise<any> {
  const spiedBlobs = {
    get: (key: string, range?: { offset: number; length: number }) => {
      gets.push({ key, ...(range ? { range } : {}) });
      return blobs.get(key, range);
    },
    presignGet: (key: string, ttl: number) => {
      presigned.push({ key, ttl });
      return blobs.presignGet(key, ttl);
    },
  };
  const deps = {
    tracking: tenantSpy(tracking, tenantsSeen),
    search: tenantSpy(search, tenantsSeen),
    blobs: spiedBlobs,
    traceNodeCap: 50,
  };
  const world = createMockWorld();
  const contextValue = createContext({
    principal: principal(tenantId, role),
    clock,
    world,
    sources: {
      ...createMockSources(world, tenantId, clock),
      runs: trackingRunsSource(deps, tenantId),
      stats: searchStatsSource(deps.search, tenantId),
    },
    auditWriter: { write: async (row) => void audits.push(row) },
  });
  return graphql({ schema, source, contextValue });
}

const codes = (result: { errors?: readonly { extensions?: { code?: unknown } }[] }) =>
  (result.errors ?? []).map((e) => e.extensions?.code);

async function index(tenantId: string, ...ids: string[]) {
  const docs = [];
  for (const id of ids)
    docs.push(toIndexDoc((await tracking.getArtifact(tenantId, id)) as Artifact));
  await search.upsert(docs);
}

/** AC3 lineage: inbound file, document, translated document, outbound file. */
async function lineage(tenantId = A) {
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
    blob: { key: `t/${tenantId}/in/orders.edi` },
  });
  const child = (parent: string, fields: Omit<NewArtifact, 'id' | 'runId'>) => {
    const id = randomUUID();
    return tracking
      .writeChildren(tenantId, parent, [{ id, runId: run.id, ...fields }])
      .then(() => id);
  };
  const doc = await child(file.id, {
    kind: 'document',
    direction: 'in',
    stage: 'parsed',
    blob: { key: `t/${tenantId}/in/orders.edi`, offset: 10, length: 20 },
  });
  const translated = await child(doc, { kind: 'document', direction: 'out', stage: 'translated' });
  const outFile = await child(translated, { kind: 'file', direction: 'out', stage: 'sent' });
  await index(tenantId, file.id, doc, translated, outFile);
  return { run, file: file.id, doc, translated, outFile };
}

describe('WP-504 artifact reads', () => {
  it('REQ-TRK-005 REQ-API-011 AC2 artifact(id) and trace read the tracking store, artifacts the index', async () => {
    const l = await lineage();
    const current = (await tracking.takeLease(A, l.doc, { stage: 'parsed' }, 300)) as Artifact;
    await tracking.completeStage(A, l.doc, {
      status: 'error',
      expectVersion: current.version,
      error: { code: 'PARSE_SYNTAX', message: 'bad' },
    });
    const result = await gql(`{
      artifact(id: "${l.doc}") { status error { code retryable help } events { level } }
      trace(artifactId: "${l.doc}") { nodes { id status } }
      artifacts(filter: { kind: DOCUMENT, direction: IN, ${WINDOW} }) { edges { node { id status } } }
    }`);
    expect(result.errors).toBeUndefined();
    expect(result.data.artifact.status).toBe('ERROR');
    expect(result.data.artifact.error).toMatchObject({ code: 'PARSE_SYNTAX', retryable: false });
    expect(result.data.trace.nodes.find((n: { id: string }) => n.id === l.doc).status).toBe(
      'ERROR',
    );
    expect(result.data.artifacts.edges).toEqual([{ node: { id: l.doc, status: 'QUEUED' } }]);
  });

  it('REQ-API-011 AC3 trace on a document returns the root inbound file and every descendant with edges', async () => {
    const l = await lineage();
    const result = await gql(`{
      trace(artifactId: "${l.translated}") {
        root { id kind direction } nodes { id } edges { parentId childId }
      }
      artifact(id: "${l.translated}") { parents { id } children { id } }
    }`);
    expect(result.errors).toBeUndefined();
    const { trace, artifact } = result.data;
    expect(trace.root).toEqual({ id: l.file, kind: 'FILE', direction: 'IN' });
    expect(trace.nodes.map((n: { id: string }) => n.id).sort()).toEqual(
      [l.file, l.doc, l.translated, l.outFile].sort(),
    );
    expect(trace.edges).toEqual(
      expect.arrayContaining([
        { parentId: l.file, childId: l.doc },
        { parentId: l.doc, childId: l.translated },
        { parentId: l.translated, childId: l.outFile },
      ]),
    );
    expect(trace.edges).toHaveLength(3);
    expect(artifact).toEqual({ parents: [{ id: l.doc }], children: [{ id: l.outFile }] });
  });

  it('REQ-API-011 AC3 trace stops at the configured node cap and shows chunk files', async () => {
    const run = await tracking.createRun(A, {
      id: randomUUID(),
      trigger: 'manual',
      startedAt: START,
    });
    const big = await tracking.createArtifact(A, {
      id: randomUUID(),
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: run.id,
    });
    const chunks: NewArtifact[] = Array.from({ length: 60 }, () => ({
      id: randomUUID(),
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: run.id,
    }));
    await tracking.writeChildren(A, big.id, chunks);
    const result = await gql(`{ trace(artifactId: "${big.id}") { nodes { id kind direction } } }`);
    expect(result.errors).toBeUndefined();
    expect(result.data.trace.nodes).toHaveLength(50);
    const missing = await gql(`{ trace(artifactId: "${randomUUID()}") { root { id } } }`);
    expect(codes(missing)).toEqual(['NOT_FOUND']);
  });
});

describe('WP-504 artifacts list', () => {
  const T0 = '2026-12-21T10:00:00.000Z';
  const doc = (fields: Partial<Artifact>): Artifact => ({
    tenantId: A,
    id: randomUUID(),
    kind: 'document',
    direction: 'in',
    stage: 'parsed',
    status: 'ok',
    test: false,
    runId: randomUUID(),
    parentIds: [],
    attempt: 0,
    ackState: 'none',
    version: 1,
    createdAt: T0,
    updatedAt: T0,
    ...fields,
  });
  const P = randomUUID();
  const cases: [string, Partial<Artifact>, Partial<Artifact>][] = [
    ['kind: FILE', { kind: 'file' }, { kind: 'document' }],
    ['direction: OUT', { direction: 'out' }, { direction: 'in' }],
    ['stage: [SENT]', { stage: 'sent' }, { stage: 'parsed' }],
    ['status: [ERROR]', { status: 'error' }, { status: 'ok' }],
    [`partnerId: "${P}"`, { toPartnerId: P }, { toPartnerId: randomUUID() }],
    [`routeId: "${P}"`, { routeId: P }, { routeId: randomUUID() }],
    [`channelId: "${P}"`, { channelId: P }, { channelId: randomUUID() }],
    ['messageType: "INVOIC"', { messageType: 'INVOIC' }, { messageType: 'ORDERS' }],
    ['businessRef: "PO-77*"', { businessRef: 'po-7781' }, { businessRef: 'PO-1' }],
    ['controlRef: "ICN42"', { controlRef: 'icn42' }, { controlRef: 'ICN43' }],
    ['filename: "orders"', { filename: 'acme_orders.edi' }, { filename: 'invoices.edi' }],
    ['test: true', { test: true }, { test: false }],
    ['ackState: [OVERDUE]', { ackState: 'overdue' }, { ackState: 'none' }],
    [
      'from: "2026-12-21T10:00:00Z", to: "2026-12-21T11:00:00Z"',
      { createdAt: '2026-12-21T10:30:00.000Z' },
      { createdAt: '2026-12-21T11:00:00.000Z' },
    ],
  ];

  it.each(cases)('REQ-API-011 AC1 ArtifactFilter %s narrows artifacts', async (arg, hit, miss) => {
    const match = doc(hit);
    await search.upsert([match, doc(miss)].map(toIndexDoc));
    const window = arg.startsWith('from') ? '' : `, ${WINDOW}`;
    const result = await gql(
      `{ artifacts(filter: { ${arg}${window} }) { edges { node { id } } } }`,
    );
    expect(result.errors).toBeUndefined();
    expect(result.data.artifacts.edges).toEqual([{ node: { id: match.id } }]);
  });

  it('REQ-API-002 AC1 page size defaults to 50, is capped at 200, and pages with after', async () => {
    const docs = Array.from({ length: 230 }, (_, i) =>
      doc({ createdAt: new Date(Date.parse(T0) + i * 1000).toISOString() }),
    );
    await search.upsert(docs.map(toIndexDoc));
    const page = (args: string) =>
      gql(`{ artifacts(filter: { ${WINDOW} }${args}) {
        edges { cursor node { id } } pageInfo { hasNextPage endCursor }
      } }`);
    const first = await page('');
    expect(first.data.artifacts.edges).toHaveLength(50);
    const capped = await page(', first: 500');
    expect(capped.data.artifacts.edges).toHaveLength(200);
    expect(capped.data.artifacts.pageInfo.hasNextPage).toBe(true);
    const next = await page(`, first: 200, after: "${capped.data.artifacts.pageInfo.endCursor}"`);
    expect(next.data.artifacts.edges).toHaveLength(30);
    expect(next.data.artifacts.pageInfo.hasNextPage).toBe(false);
    const newestFirst = [...docs].reverse().map((d) => d.id);
    const ids = (r: { data: { artifacts: { edges: { node: { id: string } }[] } } }) =>
      r.data.artifacts.edges.map((e) => e.node.id);
    expect([...ids(capped), ...ids(next)]).toEqual(newestFirst);
    // Any edge's cursor resumes right after that edge.
    const middle = first.data.artifacts.edges[9].cursor;
    const resumed = await page(`, first: 3, after: "${middle}"`);
    expect(ids(resumed)).toEqual(newestFirst.slice(10, 13));
    const bad = await page(', after: "nope"');
    expect(codes(bad)).toEqual(['BAD_USER_INPUT']);
  });

  it('Q-259 AC1 chunk files stay out of the list; an invalid window is BAD_USER_INPUT', async () => {
    const parent = doc({ kind: 'file' });
    const chunk = doc({ kind: 'file', parentIds: [parent.id] });
    await search.upsert([parent, chunk].map(toIndexDoc));
    const result = await gql(
      `{ artifacts(filter: { kind: FILE, ${WINDOW} }) { edges { node { id } } } }`,
    );
    expect(result.data.artifacts.edges).toEqual([{ node: { id: parent.id } }]);
    const reversed = await gql(
      '{ artifacts(filter: { from: "2026-12-22T00:00:00Z", to: "2026-12-21T00:00:00Z" }) { edges { node { id } } } }',
    );
    expect(codes(reversed)).toEqual(['BAD_USER_INPUT']);
  });
});

describe('WP-504 stats', () => {
  it.each([
    ['HOUR', 24],
    ['DAY', 1],
  ])(
    'CR-001 CR-033 AC4 stats per %s match counts from the seeded documents',
    async (bucket, points) => {
      const at = (h: number) => `2026-12-21T${String(h).padStart(2, '0')}:15:00.000Z`;
      const base = { tenantId: A, test: false, attempt: 0, version: 1, parentIds: [] as string[] };
      const mk = (h: number, f: Partial<Artifact>): Artifact => ({
        ...base,
        id: randomUUID(),
        kind: 'file',
        direction: 'in',
        stage: 'received',
        status: 'ok',
        runId: randomUUID(),
        ackState: 'none',
        createdAt: at(h),
        updatedAt: at(h),
        ...f,
      });
      const root = mk(9, {});
      const docs = [
        root,
        mk(9, { parentIds: [root.id] }), // chunk file: not received
        mk(9, { kind: 'document', status: 'error', error: { code: 'PARSE_SYNTAX', message: 'x' } }),
        mk(10, { kind: 'document', direction: 'out', ackState: 'overdue' }),
        mk(10, { direction: 'out', stage: 'sent' }),
        mk(10, {
          direction: 'out',
          stage: 'enveloped',
          status: 'error',
          error: { code: 'CHANNEL_AUTH', message: 'x' },
        }),
        mk(23, {}),
      ];
      await search.upsert(docs.map(toIndexDoc));
      const result = await gql(`{ stats(${WINDOW}, bucket: ${bucket}) {
      totals { filesReceived documents filesSent errors ackOverdue }
      series { at filesReceived documents filesSent errors }
      errorsByCode { key count }
    } }`);
      expect(result.errors).toBeUndefined();
      const { totals, series, errorsByCode } = result.data.stats;
      expect(totals).toEqual({
        filesReceived: 2,
        documents: 2,
        filesSent: 1,
        errors: 2,
        ackOverdue: 1,
      });
      expect(series).toHaveLength(points);
      const sum = (k: string) =>
        series.reduce((n: number, p: Record<string, number>) => n + (p[k] ?? 0), 0);
      for (const k of ['filesReceived', 'documents', 'filesSent', 'errors'])
        expect(sum(k)).toBe(totals[k]);
      if (bucket === 'HOUR') {
        expect(series[9]).toEqual({
          at: '2026-12-21T09:00:00.000Z',
          filesReceived: 1,
          documents: 1,
          filesSent: 0,
          errors: 1,
        });
      }
      expect(errorsByCode).toEqual(
        expect.arrayContaining([
          { key: 'PARSE_SYNTAX', count: 1 },
          { key: 'CHANNEL_AUTH', count: 1 },
        ]),
      );
    },
  );
});

describe('WP-504 payload access', () => {
  it('REQ-API-005 REQ-SEC-008 AC8 each downloadUrl resolution is audited and valid for 300 seconds', async () => {
    const l = await lineage();
    const query = `{ artifact(id: "${l.doc}") { downloadUrl } }`;
    const one = await gql(query);
    expect(one.errors).toBeUndefined();
    const expires = Math.floor(Date.parse(START) / 1000) + 300;
    expect(one.data.artifact.downloadUrl).toContain(`expires=${expires}`);
    expect(presigned).toEqual([{ key: `t/${A}/in/orders.edi`, ttl: 300 }]);
    await gql(query);
    expect(audits.map((a) => [a.action, a.entityId])).toEqual([
      ['artifact.download', l.doc],
      ['artifact.download', l.doc],
    ]);
    const none = await gql(`{ artifact(id: "${l.translated}") { downloadUrl } }`);
    expect(codes(none)).toEqual(['NOT_FOUND']);
  });

  it('section 15 AC8 viewers get FORBIDDEN on downloadUrl and tree', async () => {
    const l = await lineage();
    for (const field of ['downloadUrl', 'tree']) {
      const result = await gql(`{ artifact(id: "${l.doc}") { ${field} } }`, A, 'viewer');
      expect(codes(result)).toEqual(['FORBIDDEN']);
    }
    expect(audits).toEqual([]);
    expect(presigned).toEqual([]);
  });

  it('REQ-BLOB-004 REQ-BLOB-005 AC9 tree reads one record with one ranged GET', async () => {
    const run = await tracking.createRun(A, {
      id: randomUUID(),
      trigger: 'manual',
      startedAt: START,
    });
    const frame = zstdCompressSync(Buffer.from(JSON.stringify({ UNH: ['1', 'ORDERS'] })));
    const other = zstdCompressSync(Buffer.from(JSON.stringify({ other: true })));
    const key = `t/${A}/chunks/c1.cdx`;
    await blobs.put(key, Buffer.concat([Buffer.alloc(16), other, frame]), {
      tenantId: A,
      artifactId: randomUUID(),
      contentType: 'application/vnd.spur.cdx',
    });
    const id = randomUUID();
    await tracking.createArtifact(A, {
      id,
      kind: 'document',
      direction: 'in',
      stage: 'parsed',
      runId: run.id,
      tree: { key, offset: 16 + other.length, length: frame.length },
    });
    const result = await gql(`{ artifact(id: "${id}") { tree } }`);
    expect(result.errors).toBeUndefined();
    expect(result.data.artifact.tree).toEqual({ UNH: ['1', 'ORDERS'] });
    expect(gets).toEqual([{ key, range: { offset: 16 + other.length, length: frame.length } }]);
  });
});

describe('WP-504 runs', () => {
  async function seedRuns(tenantId: string) {
    const specs = [
      { trigger: 'schedule', routeId: 'r1', at: 0, done: 'ok' },
      { trigger: 'manual', routeId: 'r2', at: 60, done: 'error' },
      { trigger: 'retry', at: 120 },
      { trigger: 'schedule', routeId: 'r1', at: 180 },
    ] as const;
    const ids: string[] = [];
    for (const s of specs) {
      const startedAt = new Date(Date.parse(START) + s.at * 1000).toISOString();
      const run = await tracking.createRun(tenantId, {
        id: randomUUID(),
        trigger: s.trigger,
        startedAt,
        ...('routeId' in s ? { routeId: s.routeId } : {}),
      });
      if ('done' in s)
        await tracking.completeRun(tenantId, run.id, { status: s.done, endedAt: startedAt });
      ids.push(run.id);
    }
    return ids;
  }
  const runIds = (r: { data: { runs: { edges: { node: { id: string } }[] } } }) =>
    r.data.runs.edges.map((e) => e.node.id);

  it('CR-033 REQ-SEC-001 AC13 runs filter by trigger, status, route and window, newest first, paged', async () => {
    const [r0, r1, r2, r3] = (await seedRuns(A)) as [string, string, string, string];
    await seedRuns(B);
    const runs = (args: string) =>
      gql(`{ runs(${args}) { edges { node { id status trigger counts { pending ok error } } }
        pageInfo { hasNextPage endCursor } } }`);
    const all = await runs('first: 10');
    expect(all.errors).toBeUndefined();
    expect(runIds(all)).toEqual([r3, r2, r1, r0]);
    expect(all.data.runs.edges[0].node.counts).toEqual({ pending: 0, ok: 0, error: 0 });
    expect(runIds(await runs('filter: { trigger: [SCHEDULE] }'))).toEqual([r3, r0]);
    expect(runIds(await runs('filter: { status: [OK, ERROR] }'))).toEqual([r1, r0]);
    expect(runIds(await runs(`filter: { routeId: "r1" }`))).toEqual([r3, r0]);
    expect(
      runIds(await runs('filter: { from: "2026-12-21T08:01:00Z", to: "2026-12-21T08:03:00Z" }')),
    ).toEqual([r2, r1]);
    const first = await runs('first: 3');
    expect(runIds(first)).toEqual([r3, r2, r1]);
    expect(first.data.runs.pageInfo.hasNextPage).toBe(true);
    const rest = await runs(`first: 3, after: "${first.data.runs.pageInfo.endCursor}"`);
    expect(runIds(rest)).toEqual([r0]);
    expect(rest.data.runs.pageInfo.hasNextPage).toBe(false);
    const one = await gql(`{ run(id: "${r1}") { status trigger } }`);
    expect(one.data.run).toEqual({ status: 'ERROR', trigger: 'MANUAL' });
  });

  it('CR-033 REQ-API-002 AC13 a sparse runs filter still pages to the older match', async () => {
    // One manual run under 30 newer scheduled ones: the store stops reading before it reaches
    // the manual run, so the first page is empty and must still give a cursor to go on with.
    const at = (s: number) => new Date(Date.parse(START) + s * 1000).toISOString();
    const manual = await tracking.createRun(A, {
      id: randomUUID(),
      trigger: 'manual',
      startedAt: at(0),
    });
    for (let i = 1; i <= 30; i++) {
      await tracking.createRun(A, { id: randomUUID(), trigger: 'schedule', startedAt: at(i * 60) });
    }
    const seen: string[] = [];
    let after: string | null = null;
    for (let pages = 0; pages < 50; pages++) {
      const result = await gql(
        `{ runs(first: 2, filter: { trigger: [MANUAL] }${after ? `, after: "${after}"` : ''}) {
          edges { node { id } } pageInfo { hasNextPage endCursor } } }`,
      );
      expect(result.errors).toBeUndefined();
      seen.push(...runIds(result));
      const { hasNextPage, endCursor } = result.data.runs.pageInfo;
      if (!hasNextPage) break;
      expect(endCursor).not.toBeNull();
      after = endCursor;
    }
    expect(seen).toEqual([manual.id]);
  });

  it('CR-033 REQ-API-002 a forged runs cursor is BAD_USER_INPUT, not INTERNAL', async () => {
    await seedRuns(A);
    // The keyset cursor is valid; the store cursor inside it is not.
    const forged = (store: string) =>
      Buffer.from(JSON.stringify({ a: store, s: 0 }), 'utf8').toString('base64url');
    const runs = (after: string) =>
      gql(`{ runs(first: 2, after: "${after}") { edges { node { id } } } }`);
    for (const store of ['not a cursor', Buffer.from('[1]', 'utf8').toString('base64url')]) {
      const result = await runs(forged(store));
      expect(codes(result)).toEqual(['BAD_USER_INPUT']);
      expect(result.errors[0].message).toBe('Invalid cursor');
    }
    expect(codes(await runs('nope'))).toEqual(['BAD_USER_INPUT']);
  });

  it('CR-033 REQ-API-002 a store cursor DynamoDB rejects is BAD_USER_INPUT; other faults stay INTERNAL', async () => {
    const failing = (error: Error, after: string | null) => {
      const source = trackingRunsSource(
        {
          tracking: {
            ...tracking,
            listRuns: async () => {
              throw error;
            },
          } as TrackingStore,
          search,
          blobs,
        },
        A,
      );
      return source.listRuns({}, 2, after);
    };
    const validation = Object.assign(new Error('The provided starting key is invalid'), {
      name: 'ValidationException',
    });
    await expect(failing(validation, 'eyJQSyI6IngifQ')).rejects.toMatchObject({
      message: 'Invalid cursor',
      extensions: { code: 'BAD_USER_INPUT' },
    });
    // Without a cursor the fault is not the client's.
    await expect(failing(validation, null)).rejects.toBe(validation);
    const outage = new Error('connection reset');
    await expect(failing(outage, 'eyJQSyI6IngifQ')).rejects.toBe(outage);
  });
});

describe('WP-504 tenant isolation', () => {
  it('REQ-SEC-001 REQ-SRCH-002 AC11 tenant B cannot list, read, trace, download or count tenant A data', async () => {
    const l = await lineage(A);
    const result = await gql(
      `{
        artifact(id: "${l.doc}") { id downloadUrl tree }
        artifacts(filter: { ${WINDOW} }) { edges { node { id } } }
        runs { edges { node { id } } }
        run(id: "${l.run.id}") { id }
        stats(${WINDOW}, bucket: DAY) { totals { filesReceived documents } }
      }`,
      B,
    );
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({
      artifact: null,
      artifacts: { edges: [] },
      runs: { edges: [] },
      run: null,
      stats: { totals: { filesReceived: 0, documents: 0 } },
    });
    const trace = await gql(`{ trace(artifactId: "${l.doc}") { root { id } } }`, B);
    expect(codes(trace)).toEqual(['NOT_FOUND']);
    expect(presigned).toEqual([]);
    expect(new Set(tenantsSeen)).toEqual(new Set([B]));
  });
});
