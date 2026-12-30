import { randomUUID } from 'node:crypto';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  MemoryJobQueue,
  MemorySearchIndex,
  MemorySecretStore,
  TestClock,
} from '@spur/adapters-local';
import { generateApiKeyFor, hashApiKey } from '@spur/db';
import { CdxWriter, type EngineAdapters } from '@spur/engine';
import type { AuditRow } from '@spur/graphql';
import type {
  Artifact,
  ArtifactBlobRef,
  CompiledChannel,
  CompiledConfig,
  NewArtifact,
  ScriptRuntime,
  TrackingStore,
} from '@spur/ports';
import { toIndexDoc } from '@spur/search';
import type { JWTPayload } from 'jose';
import { apiChannelRegistry } from '../src/channel-registry.ts';
import {
  engineActionsSource,
  searchStatsSource,
  trackingRunsSource,
} from '../src/sources/monitoring.ts';
import { FakeRepo, gql, offlineChannelClients, sign, T, testServer, U } from './fakes.ts';

// The cross-scope harness (REQ-SEC-015, WP-806 AC7), the scope's counterpart of the cross-tenant
// tests of REQ-SEC-001. Requests go through the API server with real authentication (Bob is an
// operator of acme scoped to partner P) and the real monitoring sources over the memory tracking
// store, search index and blob store. `CROSS_SCOPE_PATHS` lists every monitoring query and action
// path; `REQUEST_ORIGINS` lists the ways a request reaches the API. A later package adds a row to
// either (for example MCP-origin requests or a new payload field) and the suite checks it too.

export const P = '01940000-0000-7000-8000-00000000f001';
export const Q = '01940000-0000-7000-8000-00000000f002';
const SELF = '01940000-0000-7000-8000-00000000f0ff';
export const IN_CHANNEL = '01940000-0000-7000-8000-0000000000c1';
export const OUT_CHANNEL = '01940000-0000-7000-8000-0000000000c2';
export const START = '2026-12-21T08:00:00.000Z';
export const WINDOW = { from: '2026-12-21T00:00:00Z', to: '2026-12-22T00:00:00Z' };
/**
 * WP-843 AC6: what the Trace landing page searches for. Every inbound file has the filename
 * `orders.edi` and this control ref; every document has this business ref.
 */
export const CONTROL_REF = '00000017';
export const BUSINESS_REF = 'PO-4711';

/** One tenant's artifacts: partner P's lineage with an out-of-scope branch to Q, Q's own, none. */
export interface TenantSeed {
  runId: string;
  /** P's inbound file, done: reprocessable. */
  fileP: string;
  /** P's inbound document in error: retryable and discardable. */
  docP: string;
  /** P's outbound file, sent: resendable. */
  outFileP: string;
  /** An outbound document to Q below P's document, and its sent file (out of scope). */
  outDocQ: string;
  outFileQ: string;
  /** Q's inbound file (done) and document (in error). */
  fileQ: string;
  docQ: string;
  /** Q-966: an inbound file in error with no known partner. */
  fileN: string;
}

/** The artifact ids a scope of {P} must never reveal. */
export const outOfScope = (s: TenantSeed) => [s.outDocQ, s.outFileQ, s.fileQ, s.docQ, s.fileN];
export const inScope = (s: TenantSeed) => [s.fileP, s.docP, s.outFileP];

/**
 * The parse tree seeded for a document (WP-839 AC5): it names its own artifact, so an answer
 * that holds another document's tree, or an audit of it, is caught by its id.
 */
export const seededTree = (artifactId: string) => ({ message: 'ORDERS', seededFor: artifactId });

const channel = (id: string, direction: 'in' | 'out'): CompiledChannel => ({
  id,
  code: `${direction}-${id.slice(-2)}`,
  name: id,
  direction,
  type: 'localdir',
  settings: { folder: `/nonexistent/${id}` },
  timezone: 'UTC',
  archive: false,
});

function config(tenantId: string): CompiledConfig {
  return {
    tenantId,
    version: 1,
    checksum: 'x',
    builtAt: START,
    alertRules: [],
    webhooks: [],
    routes: [],
    translationRules: [],
    grammars: [],
    mappingBundles: [],
    codeLists: [],
    envelopeProfiles: [],
    partners: [],
    partnerGroups: [],
    channels: [channel(IN_CHANNEL, 'in'), channel(OUT_CHANNEL, 'out')],
  };
}

async function finish(tracking: TrackingStore, tenantId: string, id: string, ok: boolean) {
  const a = (await tracking.getArtifact(tenantId, id)) as Artifact;
  const leased = await tracking.takeLease(tenantId, id, { stage: a.stage }, 60);
  if (leased === null) throw new Error('no lease');
  await tracking.completeStage(tenantId, id, {
    status: ok ? 'ok' : 'error',
    expectVersion: leased.version,
    ...(ok ? {} : { error: { code: 'PARSE_SYNTAX', message: 'Bad segment' } }),
  });
}

async function seedTenant(
  tracking: TrackingStore,
  blobs: MemoryBlobStore,
  tenantId: string,
): Promise<TenantSeed> {
  const run = await tracking.createRun(tenantId, {
    id: randomUUID(),
    trigger: 'schedule',
    startedAt: START,
  });
  const file = async (fields: Omit<NewArtifact, 'id' | 'runId' | 'kind' | 'stage'>) => {
    const key = `t/${tenantId}/in/${randomUUID()}`;
    await blobs.put(key, new TextEncoder().encode('UNA:+.? '), {
      tenantId,
      artifactId: randomUUID(),
      contentType: 'application/octet-stream',
    });
    const a = await tracking.createArtifact(tenantId, {
      id: randomUUID(),
      runId: run.id,
      kind: 'file',
      stage: 'received',
      channelId: IN_CHANNEL,
      filename: 'orders.edi',
      controlRef: CONTROL_REF,
      blob: { key },
      ...fields,
    });
    return a.id;
  };
  const child = async (
    parent: string,
    fields: Omit<NewArtifact, 'id' | 'runId'>,
    id: string = randomUUID(),
  ) => {
    await tracking.writeChildren(tenantId, parent, [{ id, runId: run.id, ...fields }]);
    return id;
  };
  // WP-839 AC5: every document has a parse tree, written as the process job writes them: one
  // chunk object of tree records, each document pointing at its record (REQ-BLOB-005).
  const docIds = { docP: randomUUID(), outDocQ: randomUUID(), docQ: randomUUID() };
  const trees = new CdxWriter();
  const numbers = new Map<string, number>(
    Object.values(docIds).map((id) => [id, trees.append('tree', id, seededTree(id))]),
  );
  const chunk = trees.finish();
  const chunkKey = `t/${tenantId}/cdx/${randomUUID()}`;
  await blobs.put(chunkKey, chunk.bytes, {
    tenantId,
    artifactId: docIds.docP,
    contentType: 'application/octet-stream',
  });
  const treeOf = (id: string): ArtifactBlobRef => {
    const entry = chunk.records[numbers.get(id) ?? -1];
    if (entry === undefined) throw new Error(`no tree record for ${id}`);
    return { key: chunkKey, offset: entry.offset, length: entry.length };
  };
  /** An inbound document's bytes: a range of its file's object (SPEC-Q-284). */
  const bytesIn = async (fileId: string): Promise<ArtifactBlobRef> => {
    const f = await tracking.getArtifact(tenantId, fileId);
    if (f?.blob === undefined) throw new Error(`no bytes for ${fileId}`);
    return { key: f.blob.key, offset: 0, length: 8 };
  };
  const fileP = await file({ direction: 'in', fromPartnerId: P });
  await finish(tracking, tenantId, fileP, true);
  const docP = await child(
    fileP,
    {
      kind: 'document',
      direction: 'in',
      stage: 'parsed',
      businessRef: BUSINESS_REF,
      fromPartnerId: P,
      toPartnerId: SELF,
      blob: await bytesIn(fileP),
      tree: treeOf(docIds.docP),
    },
    docIds.docP,
  );
  await finish(tracking, tenantId, docP, false);
  const sent = { kind: 'file', direction: 'out', stage: 'sent', channelId: OUT_CHANNEL } as const;
  const outFileP = await child(docP, {
    ...sent,
    toPartnerId: P,
    blob: { key: `t/${tenantId}/out/${randomUUID()}` },
  });
  await finish(tracking, tenantId, outFileP, true);
  const outDocQ = await child(
    docP,
    {
      kind: 'document',
      direction: 'out',
      stage: 'translated',
      businessRef: BUSINESS_REF,
      fromPartnerId: SELF,
      toPartnerId: Q,
      blob: { key: `t/${tenantId}/out/${randomUUID()}` },
      tree: treeOf(docIds.outDocQ),
    },
    docIds.outDocQ,
  );
  await finish(tracking, tenantId, outDocQ, true);
  const outFileQ = await child(outDocQ, {
    ...sent,
    toPartnerId: Q,
    blob: { key: `t/${tenantId}/out/${randomUUID()}` },
  });
  await finish(tracking, tenantId, outFileQ, true);
  const fileQ = await file({ direction: 'in', fromPartnerId: Q });
  await finish(tracking, tenantId, fileQ, true);
  const docQ = await child(
    fileQ,
    {
      kind: 'document',
      direction: 'in',
      stage: 'parsed',
      businessRef: BUSINESS_REF,
      fromPartnerId: Q,
      toPartnerId: SELF,
      blob: await bytesIn(fileQ),
      tree: treeOf(docIds.docQ),
    },
    docIds.docQ,
  );
  await finish(tracking, tenantId, docQ, false);
  const fileN = await file({ direction: 'in' });
  await finish(tracking, tenantId, fileN, false);
  return { runId: run.id, fileP, docP, outFileP, outDocQ, outFileQ, fileQ, docQ, fileN };
}

/** Who makes a request: Bob, operator of acme scoped to P, or Ada, unscoped admin of acme. */
export type Caller = 'scoped' | 'unscoped';

/** The OIDC claims of each caller's token; an origin adds its own (for example a client id). */
export const CALLER_CLAIMS: Record<Caller, JWTPayload> = {
  scoped: { sub: 'sub-bob', email: 'bob@acme.test', name: 'Bob' },
  unscoped: { sub: 'sub-ada', email: 'ada@acme.test', name: 'Ada' },
};

/** Claims that say who the caller is, or that the token is valid; an origin may not set them. */
const IDENTITY_CLAIMS = ['sub', 'email', 'email_verified', 'name', 'iss', 'aud', 'exp', 'nbf'];

/** A way a request reaches the API; each path runs once per origin. */
export interface RequestOrigin {
  name: string;
  /**
   * Headers of every request of this origin. They are applied after the credential, so an
   * origin may also send its own `authorization` or `x-api-key` header.
   */
  headers: Record<string, string>;
  /**
   * Claims added to the caller's signed token, for example the OAuth client the token was issued
   * to (`azp`, `client_id`). An identity claim (`sub`, `email`, `iss`, ...) is refused, so the
   * caller, and the scope under test, is always the one the test names.
   */
  claims?: JWTPayload;
}

/** The OAuth client whose tokens the stack treats as MCP requests (CR-094, WP-839). */
export const MCP_TEST_CLIENT = 'spur-mcp-test-client';

/**
 * WP-839 AC5: MCP requests, recognised by their headers or by a token of the MCP app client. The
 * stack turns MCP payload access on for acme, so payload paths resolve in scope and the suite
 * proves that a scoped Operator over MCP still sees nothing out of scope.
 */
export const MCP_ORIGINS: RequestOrigin[] = [
  {
    name: 'mcp headers',
    headers: {
      'spur-mcp-tool': 'get_document',
      'spur-mcp-call': '0b7d2b8e-4b55-4c3a-9a43-0d6f4c9b2a11',
    },
  },
  { name: 'mcp client token', headers: {}, claims: { client_id: MCP_TEST_CLIENT } },
];

/**
 * WP-807 AC3 (Q-1037): an API key Bob created. It stores no scope; it acts with Bob's scope as
 * it is now, so every path must answer through it exactly as through Bob's own token.
 */
export const SCOPED_KEY_ID = '01940000-0000-7000-8000-0000000013b0';
export const SCOPED_KEY = generateApiKeyFor(SCOPED_KEY_ID);
export const KEY_ORIGIN: RequestOrigin = {
  name: 'api key of the scoped operator',
  headers: { 'x-api-key': SCOPED_KEY },
};

export const REQUEST_ORIGINS: RequestOrigin[] = [
  { name: 'console', headers: {} },
  ...MCP_ORIGINS,
  KEY_ORIGIN,
];

/** A monitoring query or action path that names one artifact. */
export interface CrossScopePath {
  name: string;
  kind: 'read' | 'action';
  /** The GraphQL document; `$id` is the artifact id under test. */
  document: string;
  /** The artifact of a tenant seed that this path acts on, of a kind the path accepts. */
  inScope: (s: TenantSeed) => string;
  /** Out-of-scope artifacts of the same kind, each tried in turn (Q-966's partnerless included). */
  outOfScope: (s: TenantSeed) => string[];
  variables?: Record<string, unknown>;
}

const READ = (selection: string) => `query ($id: ID!) { artifact(id: $id) { id ${selection} } }`;

/** Every monitoring path that takes an artifact id (WP-806 goal; REQ-API-011). */
export const CROSS_SCOPE_PATHS: CrossScopePath[] = [
  { name: 'artifact', kind: 'read', document: READ(''), inScope: (s) => s.docP, outOfScope },
  {
    name: 'artifact events',
    kind: 'read',
    document: READ('events { level code message }'),
    inScope: (s) => s.docP,
    outOfScope,
  },
  {
    name: 'artifact parents and children',
    kind: 'read',
    document: READ('parents { id } children { id }'),
    inScope: (s) => s.docP,
    outOfScope,
  },
  {
    name: 'artifact downloadUrl',
    kind: 'read',
    document: READ('downloadUrl'),
    inScope: (s) => s.fileP,
    outOfScope: (s) => [s.fileQ, s.fileN, s.outFileQ],
  },
  {
    name: 'artifact tree',
    kind: 'read',
    document: READ('tree'),
    inScope: (s) => s.docP,
    outOfScope: (s) => [s.docQ, s.outDocQ],
  },
  // WP-839 AC5: payload fields reached through lineage and the trace (REQ-MCP-004).
  {
    name: 'artifact parents and children trees',
    kind: 'read',
    document: READ('parents { id tree } children { id tree }'),
    inScope: (s) => s.docP,
    outOfScope: (s) => [s.docQ, s.outDocQ],
  },
  {
    name: 'artifact parents and children downloadUrls',
    kind: 'read',
    document: READ('parents { id downloadUrl } children { id downloadUrl }'),
    inScope: (s) => s.docP,
    outOfScope: (s) => [s.docQ, s.outDocQ],
  },
  {
    name: 'trace node payloads',
    kind: 'read',
    document: 'query ($id: ID!) { trace(artifactId: $id) { nodes { id tree downloadUrl } } }',
    inScope: (s) => s.docP,
    outOfScope,
  },
  {
    name: 'trace root payloads',
    kind: 'read',
    document: 'query ($id: ID!) { trace(artifactId: $id) { root { id tree downloadUrl } } }',
    inScope: (s) => s.docP,
    outOfScope,
  },
  {
    name: 'trace',
    kind: 'read',
    document:
      'query ($id: ID!) { trace(artifactId: $id) { root { id } nodes { id } edges { parentId } } }',
    inScope: (s) => s.docP,
    outOfScope,
  },
  {
    name: 'retryArtifacts',
    kind: 'action',
    document: `mutation ($ids: [ID!]!) { retryArtifacts(ids: $ids) {
      run { id trigger status } errors { field code message } } }`,
    inScope: (s) => s.docP,
    outOfScope: (s) => [s.docQ, s.fileN],
  },
  {
    name: 'reprocessArtifacts',
    kind: 'action',
    document: `mutation ($ids: [ID!]!) { reprocessArtifacts(ids: $ids) {
      run { id trigger status } errors { field code message } } }`,
    inScope: (s) => s.fileP,
    outOfScope: (s) => [s.fileQ],
  },
  {
    name: 'resendArtifacts',
    kind: 'action',
    document: `mutation ($ids: [ID!]!) { resendArtifacts(ids: $ids) {
      run { id trigger status } errors { field code message } } }`,
    inScope: (s) => s.outFileP,
    outOfScope: (s) => [s.outFileQ],
  },
  {
    name: 'discardArtifacts',
    kind: 'action',
    document: `mutation ($ids: [ID!]!) { discardArtifacts(ids: $ids, reason: "scope test") {
      affected errors { field code message } } }`,
    inScope: (s) => s.docP,
    outOfScope: (s) => [s.docQ, s.fileN],
  },
];

/** Variables of a path for these ids: `$id` for reads, `$ids` for actions. */
export const variablesOf = (path: CrossScopePath, ids: string[]) =>
  path.kind === 'read' ? { id: ids[0], ...path.variables } : { ids, ...path.variables };

/** Fresh stores, both tenants seeded and indexed, and an API server over the real sources. */
export async function crossScopeStack() {
  const clock = new TestClock(START);
  const tracking = createMemoryTrackingStore({ clock });
  const search = new MemorySearchIndex();
  const blobs = new MemoryBlobStore({ clock });
  const queue = new MemoryJobQueue({ clock });
  const snapshots = new MemoryConfigSnapshots();
  for (const t of [T.acme, T.globex]) await snapshots.publish(t, config(t));
  const adapters: EngineAdapters = {
    tracking,
    blobs,
    queue,
    configSnapshots: snapshots,
    secrets: new MemorySecretStore(),
    clock,
    // The run functions never run a mapping.
    scripts: {} as ScriptRuntime,
  };
  const actionDeps = {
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
  const acme = await seedTenant(tracking, blobs, T.acme);
  const globex = await seedTenant(tracking, blobs, T.globex);
  for (const [tenantId, seed] of [
    [T.acme, acme],
    [T.globex, globex],
  ] as const) {
    const ids = Object.entries(seed).flatMap(([k, v]) => (k === 'runId' ? [] : [v]));
    const docs = await Promise.all(ids.map((id) => tracking.getArtifact(tenantId, id)));
    await search.upsert(docs.map((d) => toIndexDoc(d as Artifact)));
  }
  const repo = new FakeRepo();
  repo.scopes.set(`${T.acme}:${U.bob}`, [P]);
  repo.keys.push({
    id: SCOPED_KEY_ID,
    tenantId: T.acme,
    keyHash: hashApiKey(SCOPED_KEY),
    scopes: ['operator'],
    createdBy: U.bob,
    revokedAt: null,
    lastUsedAt: null,
  });
  // WP-839: MCP payload access is on for acme, so MCP-origin payload paths resolve in scope.
  repo.mcpTenants.add(T.acme);
  const audits: AuditRow[] = [];
  const { yoga } = testServer({
    repo,
    mcpClientIds: [MCP_TEST_CLIENT],
    auditWriter: { write: async (row) => void audits.push(row) },
    sources: (p) => ({
      runs: trackingRunsSource({ tracking, search, blobs, traceNodeCap: 50 }, p.tenantId),
      stats: searchStatsSource(search, p.tenantId),
      actions: engineActionsSource(actionDeps, p),
    }),
  });
  /** One request as `who`, in acme, from `origin`; the origin's headers come last. */
  const call = async (
    document: string,
    variables: Record<string, unknown> = {},
    who: Caller = 'scoped',
    origin: RequestOrigin = REQUEST_ORIGINS[0] as RequestOrigin,
  ) => {
    // An origin that set the subject would silently test another caller than the one named.
    const identity = Object.keys(origin.claims ?? {}).filter((k) => IDENTITY_CLAIMS.includes(k));
    if (identity.length > 0) {
      throw new Error(
        `origin ${origin.name} may not set the identity claims ${identity.join(', ')}`,
      );
    }
    const token = await sign({ ...origin.claims, ...CALLER_CLAIMS[who] });
    const headers = {
      authorization: `Bearer ${token}`,
      'x-spur-tenant': 'acme',
      ...origin.headers,
    };
    return gql(yoga, document, headers, variables);
  };
  return { tracking, search, blobs, repo, audits, acme, globex, call };
}

/** The body with every run id and the given artifact id replaced, for comparing answers. */
export function normalized(body: unknown, id: string): unknown {
  return JSON.parse(
    JSON.stringify(body)
      .replaceAll(id, '<id>')
      .replace(/"run":\{"id":"[^"]+"/g, '"run":{"id":"<run>"'),
  );
}
