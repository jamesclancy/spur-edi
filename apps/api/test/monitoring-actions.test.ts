import { randomUUID } from 'node:crypto';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  MemoryJobQueue,
  MemorySecretStore,
  TestClock,
} from '@spur/adapters-local';
import { asDocumentJob, type Role } from '@spur/domain';
import { createRunFunctions, type EngineAdapters, type RunFunctions } from '@spur/engine';
import {
  type AuditRow,
  createContext,
  createMockSources,
  createMockWorld,
  type Principal,
  schema,
} from '@spur/graphql';
import type {
  Artifact,
  CompiledChannel,
  CompiledConfig,
  NewArtifact,
  QueueName,
  Run,
  ScriptRuntime,
  TrackingStore,
} from '@spur/ports';
import { graphql } from 'graphql';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiChannelRegistry } from '../src/channel-registry.ts';
import { engineActionsSource, trackingRunsSource } from '../src/sources/monitoring.ts';
import { offlineChannelClients } from './fakes.ts';

// WP-504b: the actions over the real WP-309 run functions on the memory adapter set (AC1 to AC6).

const A = '01940000-0000-7000-8000-00000000000a';
const B = '01940000-0000-7000-8000-00000000000b';
const USER = '01940000-0000-7000-8000-000000000101';
const IN_CHANNEL = '01940000-0000-7000-8000-0000000000c1';
const OUT_CHANNEL = '01940000-0000-7000-8000-0000000000c2';
const OTHER_OUT = '01940000-0000-7000-8000-0000000000c3';
const ROUTE = '01940000-0000-7000-8000-0000000000d1';
const START = '2026-12-21T08:00:00.000Z';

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
    channels: [channel(IN_CHANNEL, 'in'), channel(OUT_CHANNEL, 'out'), channel(OTHER_OUT, 'out')],
  };
}

let clock: TestClock;
let tracking: TrackingStore;
let blobs: MemoryBlobStore;
let queue: MemoryJobQueue;
let snapshots: MemoryConfigSnapshots;
let sent: { queue: QueueName; artifactId: string; stage: string }[];
let audits: AuditRow[];
let tenantsSeen: string[];
let runsOverride: Partial<RunFunctions>;

beforeEach(async () => {
  clock = new TestClock(START);
  tracking = createMemoryTrackingStore({ clock });
  blobs = new MemoryBlobStore({ clock });
  queue = new MemoryJobQueue({ clock });
  snapshots = new MemoryConfigSnapshots();
  await snapshots.publish(A, config(A));
  await snapshots.publish(B, config(B));
  sent = [];
  const send = queue.send.bind(queue);
  vi.spyOn(queue, 'send').mockImplementation(async (name, batch, opts) => {
    await send(name, batch, opts);
    sent.push(
      ...batch
        .map(asDocumentJob)
        .map((j) => ({ queue: name, artifactId: j.artifactId, stage: j.stage })),
    );
  });
  audits = [];
  tenantsSeen = [];
  runsOverride = {};
});

function principal(tenantId: string, role: Role): Principal {
  return { kind: 'user', userId: USER, tenantId, role };
}

async function gql(
  source: string,
  vars: Record<string, unknown> = {},
  tenantId = A,
  role: Role = 'operator',
  // biome-ignore lint/suspicious/noExplicitAny: results are read dynamically per operation
): Promise<any> {
  const spied = tenantSpy(tracking, tenantsSeen);
  const adapters: EngineAdapters = {
    tracking: spied,
    blobs,
    queue,
    configSnapshots: snapshots,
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
  const runs = { ...createRunFunctions(deps), ...runsOverride };
  const p = principal(tenantId, role);
  const world = createMockWorld();
  const contextValue = createContext({
    principal: p,
    clock,
    world,
    sources: {
      ...createMockSources(world, tenantId, clock),
      runs: trackingRunsSource({ tracking: spied, search: {} as never, blobs }, tenantId),
      actions: engineActionsSource({ ...deps, runs }, p),
    },
    auditWriter: { write: async (row) => void audits.push(row) },
  });
  return graphql({ schema, source, variableValues: vars, contextValue });
}

async function newRun(tenantId = A): Promise<Run> {
  return tracking.createRun(tenantId, { id: randomUUID(), trigger: 'schedule', startedAt: START });
}

/** Leases an artifact at its stage and completes it with `status`. */
async function finish(tenantId: string, a: Artifact, status: 'ok' | 'error'): Promise<Artifact> {
  const leased = await tracking.takeLease(tenantId, a.id, { stage: a.stage }, 60);
  if (leased === null) throw new Error('no lease');
  await tracking.completeStage(tenantId, a.id, {
    status,
    expectVersion: leased.version,
    ...(status === 'error' ? { error: { code: 'PARSE_SYNTAX', message: 'Bad segment' } } : {}),
  });
  return (await tracking.getArtifact(tenantId, a.id)) as Artifact;
}

async function inboundFile(status: 'queued' | 'ok' | 'error', tenantId = A): Promise<Artifact> {
  const run = await newRun(tenantId);
  const file = await tracking.createArtifact(tenantId, {
    id: randomUUID(),
    kind: 'file',
    direction: 'in',
    stage: 'received',
    runId: run.id,
    channelId: IN_CHANNEL,
    filename: 'orders.edi',
    blob: { key: `t/${tenantId}/in/${randomUUID()}` },
  });
  return status === 'queued' ? file : finish(tenantId, file, status);
}

async function child(parent: Artifact, fields: Omit<NewArtifact, 'id' | 'runId'>) {
  const id = randomUUID();
  await tracking.writeChildren(A, parent.id, [{ id, runId: parent.runId, ...fields }]);
  return (await tracking.getArtifact(A, id)) as Artifact;
}

async function sentFile(): Promise<Artifact> {
  const root = await inboundFile('ok');
  const out = await child(root, {
    kind: 'file',
    direction: 'out',
    stage: 'sent',
    channelId: OUT_CHANNEL,
    blob: { key: `t/${A}/out/${randomUUID()}` },
  });
  return finish(A, out, 'ok');
}

const status = async (id: string, tenantId = A) =>
  (await tracking.getArtifact(tenantId, id))?.status;

const RETRY = `mutation ($ids: [ID!]!) { retryArtifacts(ids: $ids) {
  run { id trigger status } errors { field code message } } }`;
const REPROCESS = `mutation ($ids: [ID!]!) { reprocessArtifacts(ids: $ids) {
  run { id trigger } errors { field code } } }`;
const RESEND = `mutation ($ids: [ID!]!, $c: ID) { resendArtifacts(ids: $ids, channelId: $c) {
  run { id trigger } errors { field code } } }`;
const DISCARD = `mutation ($ids: [ID!]!, $r: String!) { discardArtifacts(ids: $ids, reason: $r) {
  affected errors { field code } } }`;
const RUN_ROUTE = `mutation ($id: ID!) { runRoute(routeId: $id) {
  run { id trigger status } errors { field code } } }`;
const SUBMIT = `mutation ($c: ID!, $k: String!) { submitInbound(channelId: $c, uploadKey: $k) {
  run { id trigger status } errors { field code } } }`;

const inboundKey = (tenantId = A) => `t/${tenantId}/uploads/inbound/${randomUUID()}`;

describe('retryArtifacts (WP-504b AC1)', () => {
  it('REQ-API-009 WP-504 AC5 retryArtifacts returns a RETRY run at once and requeues at the failed stage', async () => {
    const failed = await inboundFile('error');
    const ok = await inboundFile('ok');
    const failed2 = await inboundFile('error');
    const result = await gql(RETRY, { ids: [failed.id, ok.id, failed2.id] });
    expect(result.errors).toBeUndefined();
    const payload = result.data.retryArtifacts;
    expect(payload.run).toMatchObject({ trigger: 'RETRY', status: 'RUNNING' });
    expect(payload.errors).toEqual([
      expect.objectContaining({ field: ['ids', '1'], code: 'ILLEGAL_TRANSITION' }),
    ]);
    for (const id of [failed.id, failed2.id]) {
      const a = (await tracking.getArtifact(A, id)) as Artifact;
      expect(a).toMatchObject({ status: 'queued', stage: 'received', runId: payload.run.id });
    }
    expect(await status(ok.id)).toBe('ok');
    expect(sent.map((s) => s.artifactId).sort()).toEqual([failed.id, failed2.id].sort());
  });

  it('REQ-API-004 a malformed or unknown id is a NOT_FOUND error at its index', async () => {
    const failed = await inboundFile('error');
    const result = await gql(RETRY, { ids: ['nope', failed.id, randomUUID()] });
    expect(result.data.retryArtifacts.errors.map((e: { field: string[] }) => e.field)).toEqual([
      ['ids', '0'],
      ['ids', '2'],
    ]);
    expect(result.data.retryArtifacts.errors.map((e: { code: string }) => e.code)).toEqual([
      'NOT_FOUND',
      'NOT_FOUND',
    ]);
    expect(await status(failed.id)).toBe('queued');
  });
});

describe('reprocess, resend, runRoute and submitInbound (WP-504b AC2)', () => {
  it('REQ-API-009 WP-504 AC6 reprocessArtifacts returns a REPROCESS run and supersedes the old branch', async () => {
    const file = await inboundFile('ok');
    const doc = await child(file, { kind: 'document', direction: 'in', stage: 'parsed' });
    const parsed = await finish(A, doc, 'ok');
    const result = await gql(REPROCESS, { ids: [file.id, parsed.id] });
    const payload = result.data.reprocessArtifacts;
    expect(payload.run.trigger).toBe('REPROCESS');
    expect(payload.errors).toEqual([{ field: ['ids', '1'], code: 'CONFIG_INVALID' }]);
    expect(await status(file.id)).toBe('superseded');
    expect(await status(parsed.id)).toBe('superseded');
    expect(sent).toHaveLength(1);
  });

  it('REQ-API-009 WP-504 AC6 resendArtifacts returns a RESEND run and targets the given channel', async () => {
    const file = await sentFile();
    const unsent = await inboundFile('ok');
    const result = await gql(RESEND, { ids: [file.id, unsent.id], c: OTHER_OUT });
    const payload = result.data.resendArtifacts;
    expect(payload.run.trigger).toBe('RESEND');
    expect(payload.errors).toEqual([{ field: ['ids', '1'], code: 'CONFIG_INVALID' }]);
    expect(sent).toHaveLength(1);
    const delivery = (await tracking.getArtifact(A, sent[0]?.artifactId ?? '')) as Artifact;
    expect(delivery).toMatchObject({ channelId: OTHER_OUT, parentIds: [file.id] });
    expect(sent[0]?.queue).toBe('deliver');
  });

  it('REQ-API-004 resendArtifacts on a channel that is not outbound is a UserError on channelId', async () => {
    const file = await sentFile();
    const result = await gql(RESEND, { ids: [file.id], c: IN_CHANNEL });
    expect(result.data.resendArtifacts).toEqual({
      run: null,
      errors: [{ field: ['channelId'], code: 'CONFIG_INVALID' }],
    });
  });

  it('REQ-API-009 WP-504 AC6 runRoute passes the route and actor to the run function and returns a MANUAL run', async () => {
    const calls: unknown[][] = [];
    runsOverride.runRoute = async (tenantId, routeId, actor) => {
      calls.push([tenantId, routeId, actor]);
      return tracking.createRun(tenantId, {
        id: randomUUID(),
        trigger: 'manual',
        routeId,
        startedAt: START,
      });
    };
    const result = await gql(RUN_ROUTE, { id: ROUTE });
    expect(result.data.runRoute.run).toMatchObject({ trigger: 'MANUAL', status: 'RUNNING' });
    expect(calls).toEqual([[A, ROUTE, USER]]);
  });

  it('REQ-API-004 SPEC-Q-256 runRoute on an unknown route is a UserError on routeId', async () => {
    const result = await gql(RUN_ROUTE, { id: ROUTE });
    expect(result.data.runRoute).toEqual({
      run: null,
      errors: [{ field: ['routeId'], code: 'NOT_FOUND' }],
    });
  });

  it('REQ-API-009 WP-504 AC6 submitInbound receives the staged upload under a MANUAL run', async () => {
    const key = inboundKey();
    await blobs.put(key, new TextEncoder().encode('UNA:+.? '), {
      tenantId: A,
      artifactId: randomUUID(),
      contentType: 'application/octet-stream',
    });
    const result = await gql(SUBMIT, { c: IN_CHANNEL, k: key });
    expect(result.errors).toBeUndefined();
    const payload = result.data.submitInbound;
    expect(payload.errors).toEqual([]);
    expect(payload.run.trigger).toBe('MANUAL');
    expect(sent).toHaveLength(1);
    const file = (await tracking.getArtifact(A, sent[0]?.artifactId ?? '')) as Artifact;
    expect(file).toMatchObject({ kind: 'file', direction: 'in', channelId: IN_CHANNEL });
  });

  it('REQ-API-004 submitInbound with nothing uploaded, or on an outbound channel, is a UserError', async () => {
    const missing = await gql(SUBMIT, { c: IN_CHANNEL, k: inboundKey() });
    expect(missing.data.submitInbound.errors).toEqual([
      { field: ['uploadKey'], code: 'NOT_FOUND' },
    ]);
    const key = inboundKey();
    await blobs.put(key, new TextEncoder().encode('x'), {
      tenantId: A,
      artifactId: randomUUID(),
      contentType: 'application/octet-stream',
    });
    const outbound = await gql(SUBMIT, { c: OUT_CHANNEL, k: key });
    expect(outbound.data.submitInbound).toEqual({
      run: null,
      errors: [{ field: ['channelId'], code: 'NOT_FOUND' }],
    });
  });
});

describe('discardArtifacts and audit (WP-504b AC3, AC4)', () => {
  it('REQ-SEC-008 WP-504 AC7 discardArtifacts moves queued and error artifacts, with an event and one audit event', async () => {
    const queued = await inboundFile('queued');
    const failed = await inboundFile('error');
    const ok = await inboundFile('ok');
    const result = await gql(DISCARD, { ids: [queued.id, failed.id, ok.id], r: 'Duplicate' });
    expect(result.data.discardArtifacts).toEqual({
      affected: 2,
      errors: [{ field: ['ids', '2'], code: 'ILLEGAL_TRANSITION' }],
    });
    expect(await status(queued.id)).toBe('discarded');
    expect(await status(failed.id)).toBe('discarded');
    expect(await status(ok.id)).toBe('ok');
    const events = await tracking.listEvents(A, failed.id);
    expect(events.items.at(-1)).toMatchObject({
      code: 'DISCARDED',
      data: { reason: 'Duplicate', actor: USER },
    });
    const rows = audits.filter((a) => a.action === 'discardArtifacts');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tenantId: A, actorId: USER });
    expect(rows[0]?.after).toEqual({ ids: [queued.id, failed.id], reason: 'Duplicate' });
  });

  it('CR-031 discarding the last queued artifact completes its run', async () => {
    const queued = await inboundFile('queued');
    await gql(DISCARD, { ids: [queued.id], r: 'Not needed' });
    expect((await tracking.getRun(A, queued.runId))?.status).not.toBe('running');
  });

  it('REQ-SEC-008 WP-504b AC4 resendArtifacts writes one audit event naming the ids and the run', async () => {
    const file = await sentFile();
    const result = await gql(RESEND, { ids: [file.id] });
    const runId = result.data.resendArtifacts.run.id;
    const rows = audits.filter((a) => a.action === 'resendArtifacts');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ entityType: 'run', entityId: runId });
    expect(rows[0]?.after).toEqual({ runId, ids: [file.id], channelId: null });
  });
});

describe('roles and tenants (WP-504b AC5, AC6)', () => {
  const ops: [string, string, () => Record<string, unknown>][] = [
    ['runRoute', RUN_ROUTE, () => ({ id: ROUTE })],
    ['submitInbound', SUBMIT, () => ({ c: IN_CHANNEL, k: inboundKey() })],
    ['retryArtifacts', RETRY, () => ({ ids: [randomUUID()] })],
    ['reprocessArtifacts', REPROCESS, () => ({ ids: [randomUUID()] })],
    ['resendArtifacts', RESEND, () => ({ ids: [randomUUID()] })],
    ['discardArtifacts', DISCARD, () => ({ ids: [randomUUID()], r: 'x' })],
  ];

  it.each(ops)(
    'section 15 WP-504 AC12 viewers get FORBIDDEN on %s and nothing is written',
    async (_, doc, vars) => {
      const result = await gql(doc, vars(), A, 'viewer');
      expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
      expect(tenantsSeen).toEqual([]);
      expect(audits).toEqual([]);
    },
  );

  it('REQ-SEC-001 WP-504 AC11 tenant A cannot act on tenant B artifacts, routes or uploads', async () => {
    const failedB = await inboundFile('error', B);
    const queuedB = await inboundFile('queued', B);
    const retry = await gql(RETRY, { ids: [failedB.id] });
    expect(retry.data.retryArtifacts.errors).toEqual([
      expect.objectContaining({ field: ['ids', '0'], code: 'NOT_FOUND' }),
    ]);
    const discard = await gql(DISCARD, { ids: [queuedB.id], r: 'x' });
    expect(discard.data.discardArtifacts).toEqual({
      affected: 0,
      errors: [{ field: ['ids', '0'], code: 'NOT_FOUND' }],
    });
    const route = await gql(RUN_ROUTE, { id: ROUTE });
    expect(route.data.runRoute.run).toBeNull();
    const keyB = inboundKey(B);
    await blobs.put(keyB, new TextEncoder().encode('x'), {
      tenantId: B,
      artifactId: randomUUID(),
      contentType: 'application/octet-stream',
    });
    const submit = await gql(SUBMIT, { c: IN_CHANNEL, k: keyB });
    expect(submit.data.submitInbound).toEqual({
      run: null,
      errors: [{ field: ['uploadKey'], code: 'FIELD_INVALID' }],
    });
    expect(await status(failedB.id, B)).toBe('error');
    expect(await status(queuedB.id, B)).toBe('queued');
    expect(new Set(tenantsSeen)).toEqual(new Set([A]));
  });
});
