import { randomUUID } from 'node:crypto';
import { childId } from '@spur/domain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  AckDueShard,
  Artifact,
  KeyPage,
  KeyPageRequest,
  NewArtifact,
  RunCounterShard,
  SideEffects,
  TrackingStore,
} from '../src/index.ts';
import { type AdapterCleanup, type AdapterFactory, expectSpurError } from './helpers.ts';

export interface TrackingStoreHarness {
  store: TrackingStore;
  /** The store's clock (a test clock). */
  now(): Date;
  /** Moves the store's clock forward. */
  advanceSeconds(seconds: number): Promise<void>;
}

const LEASE_SECONDS = 300;
const SHA = 'a'.repeat(64);

function newFile(overrides: Partial<NewArtifact> = {}): NewArtifact {
  return {
    id: randomUUID(),
    kind: 'file',
    direction: 'in',
    stage: 'received',
    runId: randomUUID(),
    ...overrides,
  };
}

async function allPages<T>(read: (page: KeyPageRequest) => Promise<KeyPage<T>>): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await read({ limit: 50, ...(cursor === undefined ? {} : { cursor }) });
    out.push(...page.items);
    cursor = page.cursor;
  } while (cursor !== undefined);
  return out;
}

/**
 * REQ-ARC-003 shared TrackingStore suite (WP-010). Every test uses a fresh tenant id, so a suite
 * can share one table; the cross-tenant sweeps (GSI2, GSI3) are filtered to the test's tenant.
 */
export function describeTrackingStore(
  name: string,
  makeAdapter: AdapterFactory<TrackingStoreHarness>,
  cleanup: AdapterCleanup<TrackingStoreHarness> = async () => {},
): void {
  describe(`REQ-ARC-003 TrackingStore contract: ${name}`, () => {
    let h: TrackingStoreHarness;
    let store: TrackingStore;
    let tenant: string;
    const iso = (offsetSeconds = 0): string =>
      new Date(h.now().getTime() + offsetSeconds * 1000).toISOString();

    beforeEach(async () => {
      h = await makeAdapter();
      store = h.store;
      tenant = randomUUID();
    });
    afterEach(async () => {
      await cleanup(h);
    });

    const leased = async (overrides: Partial<NewArtifact> = {}): Promise<Artifact> => {
      const a = await store.createArtifact(tenant, newFile(overrides));
      const lease = await store.takeLease(tenant, a.id, { stage: a.stage }, LEASE_SECONDS);
      expect(lease).not.toBeNull();
      return lease as Artifact;
    };

    // ----- Artifacts

    it('REQ-ARC-001 createArtifact applies defaults and a repeat returns the stored item', async () => {
      const input = newFile({ filename: 'orders.edi', blob: { key: 'k', offset: 0, length: 10 } });
      const created = await store.createArtifact(tenant, input);
      expect(created).toMatchObject({
        tenantId: tenant,
        id: input.id,
        status: 'queued',
        attempt: 0,
        ackState: 'none',
        test: false,
        parentIds: [],
        version: 1,
        filename: 'orders.edi',
        blob: { key: 'k', offset: 0, length: 10 },
      });
      expect(await store.getArtifact(tenant, input.id)).toEqual(created);
      await h.advanceSeconds(5);
      const again = await store.createArtifact(tenant, { ...input, filename: 'other.edi' });
      expect(again).toEqual(created);
      expect(await store.getArtifact(randomUUID(), input.id)).toBeNull();
    });

    it('REQ-CON-003 createArtifact validates its input with SpurError', async () => {
      await expectSpurError(
        store.createArtifact(tenant, { ...newFile(), stage: 'nowhere' } as unknown as NewArtifact),
        'CONFIG_INVALID',
      );
      await expectSpurError(store.createArtifact('not#a-tenant', newFile()), 'CONFIG_INVALID');
    });

    // ----- Leases (REQ-ENG-003)

    it('REQ-ENG-003 concurrent lease has one winner', async () => {
      const a = await store.createArtifact(tenant, newFile());
      const results = await Promise.all([
        store.takeLease(tenant, a.id, { stage: 'received' }, LEASE_SECONDS),
        store.takeLease(tenant, a.id, { stage: 'received' }, LEASE_SECONDS),
      ]);
      const winners = results.filter((r) => r !== null);
      expect(winners).toHaveLength(1);
      expect(winners[0]).toMatchObject({
        status: 'processing',
        version: 2,
        leaseUntil: iso(LEASE_SECONDS),
      });
    });

    it('REQ-ENG-003 lease on an artifact whose leaseUntil has passed succeeds', async () => {
      const first = await leased();
      expect(await store.takeLease(tenant, first.id, { stage: 'received' }, 60)).toBeNull();
      await h.advanceSeconds(LEASE_SECONDS + 1);
      const second = await store.takeLease(tenant, first.id, { stage: 'received' }, 60);
      expect(second).toMatchObject({ status: 'processing', version: 3, leaseUntil: iso(60) });
    });

    it('REQ-ENG-003 lease with the wrong expected stage fails and writes nothing', async () => {
      const a = await store.createArtifact(tenant, newFile());
      expect(await store.takeLease(tenant, a.id, { stage: 'parsed' }, LEASE_SECONDS)).toBeNull();
      expect(await store.getArtifact(tenant, a.id)).toEqual(a);
      expect(await store.takeLease(tenant, randomUUID(), { stage: 'received' }, 60)).toBeNull();
    });

    // ----- Children (REQ-ENG-004)

    it('REQ-ENG-004 writeChildren twice with the same UUIDv5 ids creates each child and link once', async () => {
      const parent = await leased();
      const children = [0, 1].map((i) =>
        newFile({
          id: childId(parent.id, 'parsed', i),
          kind: 'document',
          stage: 'parsed',
          runId: parent.runId,
          messageType: 'ORDERS',
        }),
      );
      await store.writeChildren(tenant, parent.id, children);
      const c0 = children[0] as NewArtifact;
      // A child that has moved on is not reset by the repeat.
      await store.takeLease(tenant, c0.id, { stage: 'parsed' }, LEASE_SECONDS);
      await store.writeChildren(tenant, parent.id, children);

      const links = await allPages((p) => store.listChildren(tenant, parent.id, p));
      expect(links).toHaveLength(2);
      expect(links.map((l) => l.childId).sort()).toEqual(children.map((c) => c.id).sort());
      expect(links[0]).toMatchObject({ parentId: parent.id, kind: 'document', stage: 'parsed' });
      expect(await store.getArtifact(tenant, c0.id)).toMatchObject({
        status: 'processing',
        version: 2,
        parentIds: [parent.id],
      });
      expect(await store.getArtifact(tenant, (children[1] as NewArtifact).id)).toMatchObject({
        status: 'queued',
        version: 1,
      });
    });

    it('REQ-ENG-004 listChildren pages with a cursor', async () => {
      const parent = await leased();
      const children = Array.from({ length: 30 }, (_, i) =>
        newFile({ id: childId(parent.id, 'parsed', i), kind: 'document', stage: 'parsed' }),
      );
      await store.writeChildren(tenant, parent.id, children);
      const first = await store.listChildren(tenant, parent.id, { limit: 20 });
      expect(first.items).toHaveLength(20);
      expect(first.cursor).toBeTypeOf('string');
      const second = await store.listChildren(tenant, parent.id, {
        limit: 20,
        cursor: first.cursor as string,
      });
      expect(second.items).toHaveLength(10);
      expect(second.cursor).toBeUndefined();
      await expectSpurError(
        store.listChildren(tenant, parent.id, { cursor: 'not-a-cursor' }),
        'CONFIG_INVALID',
      );
    });

    // ----- Stage completion and status (REQ-ENG-005, REQ-ENG-001)

    it('REQ-ENG-005 completeStage flips the artifact with a condition on its version', async () => {
      const a = await leased();
      await expectSpurError(
        store.completeStage(tenant, a.id, { status: 'ok', expectVersion: a.version - 1 }),
        'CONFLICT',
      );
      await store.completeStage(tenant, a.id, {
        status: 'ok',
        expectVersion: a.version,
        stage: 'parsed',
        fields: { editype: 'x12', messageType: '850' },
      });
      const done = await store.getArtifact(tenant, a.id);
      expect(done).toMatchObject({
        status: 'ok',
        stage: 'parsed',
        editype: 'x12',
        messageType: '850',
        version: a.version + 1,
      });
      expect(done?.leaseUntil).toBeUndefined();
      await expectSpurError(
        store.completeStage(tenant, randomUUID(), { status: 'ok', expectVersion: 1 }),
        'NOT_FOUND',
      );
    });

    it('REQ-ENG-001 completeStage with error records the error', async () => {
      const a = await leased();
      await store.completeStage(tenant, a.id, {
        status: 'error',
        expectVersion: a.version,
        error: { code: 'PARSE_SYNTAX', message: 'Bad separator', details: { line: 3 } },
      });
      expect(await store.getArtifact(tenant, a.id)).toMatchObject({
        status: 'error',
        error: { code: 'PARSE_SYNTAX', message: 'Bad separator', details: { line: 3 } },
      });
    });

    it('REQ-ENG-001 an illegal transition throws SpurError and writes nothing', async () => {
      const a = await store.createArtifact(tenant, newFile());
      await expectSpurError(
        store.transitionStatus(tenant, a.id, { from: 'queued', to: 'ok' }),
        'ILLEGAL_TRANSITION',
      );
      await expectSpurError(
        store.completeStage(tenant, a.id, { status: 'ok', expectVersion: a.version }),
        'ILLEGAL_TRANSITION',
      );
      expect(await store.getArtifact(tenant, a.id)).toEqual(a);
    });

    it('REQ-ENG-001 transitionStatus applies legal moves and guards status and version', async () => {
      const a = await leased();
      await store.completeStage(tenant, a.id, {
        status: 'error',
        expectVersion: a.version,
        error: { code: 'CHANNEL_UNREACHABLE', message: 'timeout' },
      });
      await expectSpurError(
        store.transitionStatus(tenant, a.id, { from: 'error', to: 'queued', expectVersion: 1 }),
        'CONFLICT',
      );
      await expectSpurError(
        store.transitionStatus(tenant, a.id, { from: 'ok', to: 'superseded' }),
        'CONFLICT',
      );
      const retried = await store.transitionStatus(tenant, a.id, {
        from: 'error',
        to: 'queued',
        stage: 'received',
      });
      expect(retried).toMatchObject({ status: 'queued', version: a.version + 2 });
      expect(retried.error).toBeUndefined();
      expect(await store.getArtifact(tenant, a.id)).toEqual(retried);
      const discarded = await store.transitionStatus(tenant, a.id, {
        from: 'queued',
        to: 'discarded',
      });
      expect(discarded.status).toBe('discarded');
      await expectSpurError(
        store.transitionStatus(tenant, randomUUID(), { from: 'queued', to: 'discarded' }),
        'NOT_FOUND',
      );
    });

    // ----- Events

    it('section 7 appendEvents and listEvents keep time and sequence order', async () => {
      const a = await store.createArtifact(tenant, newFile());
      const at = iso();
      await store.appendEvents(tenant, a.id, [
        { at, level: 'info', message: 'first', code: 'STATE' },
        { at, level: 'error', message: 'second', data: { from: 'queued' } },
      ]);
      await store.appendEvents(tenant, a.id, [{ at, level: 'warn', message: 'third' }]);
      await store.appendEvents(tenant, a.id, [{ at: iso(1), level: 'info', message: 'fourth' }]);
      const events = await allPages((p) => store.listEvents(tenant, a.id, p));
      expect(events.map((e) => e.message)).toEqual(['first', 'second', 'third', 'fourth']);
      expect(events[1]).toMatchObject({
        artifactId: a.id,
        at,
        level: 'error',
        data: { from: 'queued' },
      });
      expect(new Set(events.map((e) => `${e.at}/${e.seq}`)).size).toBe(4);
    });

    // ----- Runs (REQ-TRK-003)

    it('REQ-TRK-003 run counters summed across 16 shards equal 200 concurrent increments', async () => {
      const run = await store.createRun(tenant, {
        id: randomUUID(),
        trigger: 'manual',
        startedAt: iso(),
      });
      await Promise.all(
        Array.from({ length: 200 }, (_, i) =>
          store.addRunCounts(tenant, run.id, (i % 16) as RunCounterShard, {
            ok: 1,
            ...(i % 4 === 0 ? { error: 1 } : {}),
          }),
        ),
      );
      await store.addRunCounts(tenant, run.id, 3, { pending: 5 });
      await store.addRunCounts(tenant, run.id, 3, { pending: -2 });
      await store.addRunCounts(tenant, run.id, 3, {});
      expect(await store.getRunCounts(tenant, run.id)).toEqual({ pending: 3, ok: 200, error: 50 });
      expect(await store.getRunCounts(tenant, randomUUID())).toEqual({
        pending: 0,
        ok: 0,
        error: 0,
      });
    });

    it('REQ-ARC-001 createRun is idempotent and completeRun completes once', async () => {
      const input = {
        id: randomUUID(),
        trigger: 'schedule' as const,
        startedAt: iso(),
        routeId: 'r1',
      };
      const run = await store.createRun(tenant, input);
      expect(run).toEqual({ ...input, tenantId: tenant, status: 'running' });
      expect(await store.createRun(tenant, { ...input, routeId: 'r2' })).toEqual(run);
      expect(await store.getRun(tenant, run.id)).toEqual(run);
      const done = await store.completeRun(tenant, run.id, { status: 'ok', endedAt: iso(9) });
      expect(done).toMatchObject({ status: 'ok', endedAt: iso(9) });
      expect(await store.completeRun(tenant, run.id, { status: 'ok', endedAt: iso(9) })).toEqual(
        done,
      );
      await expectSpurError(
        store.completeRun(tenant, run.id, { status: 'error', endedAt: iso(10) }),
        'CONFLICT',
      );
      await expectSpurError(
        store.completeRun(tenant, randomUUID(), { status: 'ok', endedAt: iso() }),
        'NOT_FOUND',
      );
    });

    // ----- Merge batches

    it('section 7 merge batches open once, count members idempotently and close in order', async () => {
      const mergeKey = `mk-${randomUUID()}`;
      const b1 = randomUUID();
      const batch = await store.openMergeBatch(tenant, mergeKey, { batchId: b1, flushAt: iso(60) });
      expect(batch).toEqual({
        mergeKey,
        batchId: b1,
        status: 'open',
        memberCount: 0,
        flushAt: iso(60),
      });
      expect(await store.openMergeBatch(tenant, mergeKey, { batchId: randomUUID() })).toEqual(
        batch,
      );
      const members = [randomUUID(), randomUUID()].map((artifactId) => ({
        mergeKey,
        batchId: b1,
        artifactId,
        ref: { key: 'chunk.cdx', offset: 0, length: 10 },
      }));
      for (const m of members) await store.addMergeMember(tenant, m);
      await store.addMergeMember(tenant, members[0] as (typeof members)[number]);
      expect(await store.getMergeBatch(tenant, mergeKey, b1)).toMatchObject({ memberCount: 2 });
      const listed = await allPages((p) => store.listMergeMembers(tenant, mergeKey, b1, p));
      expect(listed.map((m) => m.artifactId).sort()).toEqual(
        members.map((m) => m.artifactId).sort(),
      );

      await expectSpurError(store.closeMergeBatch(tenant, mergeKey, b1, 'flushed'), 'CONFLICT');
      expect(await store.closeMergeBatch(tenant, mergeKey, b1, 'flushing')).toMatchObject({
        status: 'flushing',
      });
      await expectSpurError(
        store.addMergeMember(tenant, {
          ...(members[0] as (typeof members)[number]),
          artifactId: randomUUID(),
        }),
        'CONFLICT',
      );
      expect(await store.closeMergeBatch(tenant, mergeKey, b1, 'flushed')).toMatchObject({
        status: 'flushed',
        memberCount: 2,
      });
      await expectSpurError(store.openMergeBatch(tenant, mergeKey, { batchId: b1 }), 'CONFLICT');
      const b2 = randomUUID();
      expect(await store.openMergeBatch(tenant, mergeKey, { batchId: b2 })).toMatchObject({
        batchId: b2,
        status: 'open',
      });
      expect(await store.getMergeBatch(tenant, mergeKey, randomUUID())).toBeNull();
    });

    // ----- Counters (REQ-SCR-007, REQ-CNT-001)

    it('REQ-SCR-007 allocateCounter is idempotent per artifact, key and call index', async () => {
      const artifactId = randomUUID();
      const first = await store.allocateCounter(tenant, 'invoice', { artifactId, callIndex: 0 });
      const again = await store.allocateCounter(tenant, 'invoice', { artifactId, callIndex: 0 });
      expect(first).toBe(1n);
      expect(again).toBe(1n);
      expect(await store.getCounter(tenant, 'invoice')).toBe(1n);
      expect(await store.allocateCounter(tenant, 'invoice', { artifactId, callIndex: 1 })).toBe(2n);
      expect(await store.allocateCounter(tenant, 'invoice', { artifactId, callIndex: 2 })).toBe(3n);
      expect(await store.getCounter(tenant, 'invoice')).toBe(3n);
      const allocations = await store.listCounterAllocations(tenant, artifactId);
      expect(allocations.sort((a, b) => a.callIndex - b.callIndex)).toEqual([
        { artifactId, key: 'invoice', callIndex: 0, value: 1n },
        { artifactId, key: 'invoice', callIndex: 1, value: 2n },
        { artifactId, key: 'invoice', callIndex: 2, value: 3n },
      ]);
    });

    it('REQ-CNT-001 50 concurrent allocations give 50 distinct values', async () => {
      const values = await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          store.allocateCounter(tenant, 'asn', { artifactId: randomUUID(), callIndex: i % 3 }),
        ),
      );
      expect(new Set(values).size).toBe(50);
      expect([...values].sort((a, b) => (a < b ? -1 : 1))).toEqual(
        Array.from({ length: 50 }, (_, i) => BigInt(i + 1)),
      );
      expect(await store.getCounter(tenant, 'asn')).toBe(50n);
    });

    it('REQ-CNT-002 resetCounter, getCounter and listCounters by prefix', async () => {
      expect(await store.getCounter(tenant, 'po-2026')).toBeNull();
      await store.resetCounter(tenant, 'po-2026', 41n);
      await store.resetCounter(tenant, 'po-2027', 0n);
      await store.resetCounter(tenant, 'asn', 7n);
      await store.resetCounter(randomUUID(), 'po-2026', 9n);
      expect(
        await store.allocateCounter(tenant, 'po-2026', { artifactId: randomUUID(), callIndex: 0 }),
      ).toBe(42n);
      const listed = await allPages((p) => store.listCounters(tenant, 'po-', p));
      expect(listed.sort((a, b) => a.key.localeCompare(b.key))).toEqual([
        { key: 'po-2026', value: 42n },
        { key: 'po-2027', value: 0n },
      ]);
      expect(await allPages((p) => store.listCounters(tenant, '', p))).toHaveLength(3);
      await expectSpurError(store.resetCounter(tenant, 'po-2026', -1n), 'CONFIG_INVALID');
    });

    // ----- Side effects (REQ-ENG-005, REQ-SCR-006, REQ-ST-001)

    it('REQ-ENG-005 a side-effect commit applies counters and state together', async () => {
      const artifactId = randomUUID();
      await store.resetCounter(tenant, 'inv', 10n);
      const effects: SideEffects = {
        counters: [
          { key: 'inv', callIndex: 0, value: 11n },
          { key: 'inv', callIndex: 1, value: 12n },
          { key: 'fresh', callIndex: 2, value: 1n },
        ],
        state: [
          { op: 'set', namespace: 'orders', key: 'PO1', value: { asn: 'A1' }, expectVersion: null },
          {
            op: 'set',
            namespace: 'orders',
            key: 'PO2',
            value: [1, 2],
            ttlSeconds: 60,
            expectVersion: null,
          },
        ],
      };
      await store.commitSideEffects(tenant, artifactId, effects);
      expect(await store.getCounter(tenant, 'inv')).toBe(12n);
      expect(await store.getCounter(tenant, 'fresh')).toBe(1n);
      expect(await store.listCounterAllocations(tenant, artifactId)).toHaveLength(3);
      expect(await store.getState(tenant, 'orders', 'PO1')).toEqual({
        namespace: 'orders',
        key: 'PO1',
        value: { asn: 'A1' },
        version: 1,
      });
      expect(await store.getState(tenant, 'orders', 'PO2')).toMatchObject({ expiresAt: iso(60) });
      // A retried document repeats the same calls: nothing moves.
      await store.commitSideEffects(tenant, artifactId, { counters: effects.counters, state: [] });
      expect(await store.getCounter(tenant, 'inv')).toBe(12n);
      await expectSpurError(
        store.commitSideEffects(tenant, artifactId, {
          counters: [{ key: 'inv', callIndex: 0, value: 99n }],
          state: [],
        }),
        'CONFLICT',
      );
      await store.commitSideEffects(tenant, artifactId, { counters: [], state: [] });
    });

    it('REQ-SCR-006 a stale state version fails the whole commit with no partial effect', async () => {
      const artifactId = randomUUID();
      await store.putState(tenant, { namespace: 'n', key: 'k', value: 1 }, null);
      await expectSpurError(
        store.commitSideEffects(tenant, artifactId, {
          counters: [{ key: 'c', callIndex: 0, value: 1n }],
          state: [
            { op: 'set', namespace: 'n', key: 'other', value: 'x', expectVersion: null },
            { op: 'set', namespace: 'n', key: 'k', value: 2, expectVersion: 7 },
          ],
        }),
        'CONFLICT',
      );
      expect(await store.getCounter(tenant, 'c')).toBeNull();
      expect(await store.listCounterAllocations(tenant, artifactId)).toEqual([]);
      expect(await store.getState(tenant, 'n', 'other')).toBeNull();
      expect(await store.getState(tenant, 'n', 'k')).toMatchObject({ value: 1, version: 1 });
    });

    it('REQ-SCR-006 a counter that moved since the script read it fails the commit', async () => {
      await store.resetCounter(tenant, 'c', 5n);
      await expectSpurError(
        store.commitSideEffects(tenant, randomUUID(), {
          counters: [{ key: 'c', callIndex: 0, value: 5n }],
          state: [{ op: 'set', namespace: 'n', key: 'k', value: 1, expectVersion: null }],
        }),
        'CONFLICT',
      );
      expect(await store.getCounter(tenant, 'c')).toBe(5n);
      expect(await store.getState(tenant, 'n', 'k')).toBeNull();
    });

    it('REQ-ENG-005 a commit above 100 items is rejected and writes nothing', async () => {
      const state = Array.from({ length: 101 }, (_, i) => ({
        op: 'set' as const,
        namespace: 'bulk',
        key: `k${i}`,
        value: i,
        expectVersion: null,
      }));
      await expectSpurError(
        store.commitSideEffects(tenant, randomUUID(), { counters: [], state }),
        'CONFIG_INVALID',
      );
      expect(await store.getState(tenant, 'bulk', 'k0')).toBeNull();
      await expectSpurError(
        store.commitSideEffects(tenant, randomUUID(), {
          counters: [],
          state: [
            { op: 'set', namespace: 'n', key: 'k', value: 1, expectVersion: null },
            { op: 'delete', namespace: 'n', key: 'k', expectVersion: null },
          ],
        }),
        'CONFIG_INVALID',
      );
    });

    it('REQ-ST-001 state entries use optimistic versions and optional TTL', async () => {
      const v1 = await store.putState(tenant, { namespace: 'po', key: '1', value: { n: 1 } }, null);
      expect(v1).toEqual({ namespace: 'po', key: '1', value: { n: 1 }, version: 1 });
      await expectSpurError(
        store.putState(tenant, { namespace: 'po', key: '1', value: 0 }, null),
        'CONFLICT',
      );
      const v2 = await store.putState(tenant, { namespace: 'po', key: '1', value: { n: 2 } }, 1);
      expect(v2.version).toBe(2);
      await expectSpurError(
        store.putState(tenant, { namespace: 'po', key: '1', value: 0 }, 1),
        'CONFLICT',
      );
      await expectSpurError(store.deleteState(tenant, 'po', '1', 1), 'CONFLICT');
      await store.deleteState(tenant, 'po', '1', 2);
      expect(await store.getState(tenant, 'po', '1')).toBeNull();
      await store.deleteState(tenant, 'po', 'missing');

      await store.putState(tenant, { namespace: 'po', key: 't', value: 'x', ttlSeconds: 60 }, null);
      expect(await store.getState(tenant, 'po', 't')).toMatchObject({ expiresAt: iso(60) });
      await h.advanceSeconds(61);
      expect(await store.getState(tenant, 'po', 't')).toBeNull();
      expect(
        await store.putState(tenant, { namespace: 'po', key: 't', value: 'y' }, null),
      ).toMatchObject({ version: 1 });
      await expectSpurError(
        store.putState(tenant, { namespace: 'po', key: 'big', value: 'x'.repeat(70_000) }, null),
        'CONFIG_INVALID',
      );
    });

    // ----- Duplicates (REQ-CH-003, REQ-ENV-004)

    it('REQ-CH-003 recording the same inbound-seen key twice returns the first artifact id', async () => {
      const first = randomUUID();
      const entry = {
        channelId: 'ch1',
        sha256: SHA,
        filename: 'a.edi',
        seenAt: iso(),
        ttlSeconds: 3600,
      };
      expect(await store.recordInboundSeen(tenant, { ...entry, artifactId: first })).toEqual({
        artifactId: first,
        duplicate: false,
      });
      expect(await store.recordInboundSeen(tenant, { ...entry, artifactId: randomUUID() })).toEqual(
        {
          artifactId: first,
          duplicate: true,
        },
      );
      expect(await store.getInboundSeen(tenant, entry)).toEqual({
        channelId: 'ch1',
        sha256: SHA,
        filename: 'a.edi',
        firstArtifactId: first,
        seenAt: entry.seenAt,
      });
      // After the duplicate window the key is free again.
      await h.advanceSeconds(3601);
      expect(await store.getInboundSeen(tenant, entry)).toBeNull();
      const later = randomUUID();
      expect(
        await store.recordInboundSeen(tenant, { ...entry, seenAt: iso(), artifactId: later }),
      ).toEqual({ artifactId: later, duplicate: false });
    });

    it('REQ-ENV-004 recording the same control number twice returns the first artifact id', async () => {
      const key = {
        partnerId: 'p1',
        standard: 'x12' as const,
        level: 'interchange',
        direction: 'in' as const,
        value: '000000001',
      };
      const first = randomUUID();
      expect(await store.recordControlNumber(tenant, { ...key, artifactId: first })).toEqual({
        artifactId: first,
        duplicate: false,
      });
      expect(await store.recordControlNumber(tenant, { ...key, artifactId: randomUUID() })).toEqual(
        { artifactId: first, duplicate: true },
      );
      expect(await store.getControlNumber(tenant, key)).toEqual({ ...key, artifactId: first });
      expect(await store.getControlNumber(tenant, { ...key, value: '000000002' })).toBeNull();
    });

    it('REQ-TRK-001 CR-029 filenames, control numbers and state keys may contain #', async () => {
      for (const value of ['a#b', '#', 'C#x']) {
        const [first, second] = [randomUUID(), randomUUID()];
        const seen = {
          channelId: 'ch1',
          sha256: SHA,
          filename: value,
          seenAt: iso(),
          ttlSeconds: 3600,
        };
        const number = {
          partnerId: 'p1',
          standard: 'edifact' as const,
          level: 'interchange',
          direction: 'in' as const,
          value,
        };
        for (const [artifactId, duplicate] of [
          [first, false],
          [second, true],
        ] as const) {
          const expected = { artifactId: first, duplicate };
          expect(await store.recordInboundSeen(tenant, { ...seen, artifactId })).toEqual(expected);
          expect(await store.recordControlNumber(tenant, { ...number, artifactId })).toEqual(
            expected,
          );
        }
        expect(await store.getInboundSeen(tenant, seen)).toMatchObject({
          filename: value,
          firstArtifactId: first,
        });
        expect(await store.getControlNumber(tenant, number)).toEqual({
          ...number,
          artifactId: first,
        });
        await store.putState(tenant, { namespace: 'ns', key: value, value: 1 }, null);
        expect(await store.getState(tenant, 'ns', value)).toMatchObject({ key: value, value: 1 });
        await expectSpurError(
          store.putState(tenant, { namespace: 'ns', key: value, value: 2 }, null),
          'CONFLICT',
        );
        await store.deleteState(tenant, 'ns', value);
        expect(await store.getState(tenant, 'ns', value)).toBeNull();
      }
    });

    // ----- Indexes (section 7)

    it('section 7 GSI1 returns only outbound artifacts with a control reference, tenant-scoped', async () => {
      const out = { direction: 'out' as const, toPartnerId: 'p9', controlRef: '000000042' };
      const a1 = await store.createArtifact(tenant, newFile(out));
      await h.advanceSeconds(1);
      const a2 = await store.createArtifact(tenant, newFile(out));
      await store.createArtifact(tenant, newFile({ direction: 'out', toPartnerId: 'p9' }));
      await store.createArtifact(tenant, newFile({ ...out, direction: 'in' }));
      await store.createArtifact(randomUUID(), newFile(out));
      const found = await store.findByControlRef(tenant, 'p9', '000000042');
      expect(found.map((a) => a.id)).toEqual([a1.id, a2.id]);
      expect(await store.findByControlRef(tenant, 'p9', '000000043')).toEqual([]);
    });

    it('section 7 GSI2 returns only artifacts with ackState expected in the hour bucket', async () => {
      const due = iso(3600);
      const bucket = due.slice(0, 13).replace(/[-T]/g, '');
      const expected = await store.createArtifact(
        tenant,
        newFile({ direction: 'out', ackState: 'expected', ackDueAt: due }),
      );
      await store.createArtifact(
        tenant,
        newFile({ direction: 'out', ackState: 'none', ackDueAt: due }),
      );
      await store.createArtifact(tenant, newFile({ direction: 'out', ackState: 'expected' }));
      const found: Artifact[] = [];
      for (let shard = 0; shard < 8; shard++) {
        found.push(...(await allPages((p) => store.listAckDue(bucket, shard as AckDueShard, p))));
      }
      expect(found.filter((a) => a.tenantId === tenant).map((a) => a.id)).toEqual([expected.id]);
      await expectSpurError(store.listAckDue('2026', 0), 'CONFIG_INVALID');
    });

    it('section 7 GSI3 returns only processing items whose lease ended before the cut-off', async () => {
      const a = await leased();
      await store.createArtifact(tenant, newFile());
      const done = await leased();
      await store.completeStage(tenant, done.id, { status: 'ok', expectVersion: done.version });
      const sweep = async (before: string): Promise<string[]> => {
        const ids: string[] = [];
        for (let shard = 0; shard < 16; shard++) {
          const items = await allPages((p) =>
            store.listExpiredLeases(shard as RunCounterShard, before, p),
          );
          ids.push(...items.filter((i) => i.tenantId === tenant).map((i) => i.id));
        }
        return ids;
      };
      expect(await sweep(iso())).toEqual([]);
      expect(await sweep(iso(LEASE_SECONDS + 1))).toEqual([a.id]);
    });

    // ----- Config pointer (REQ-ARC-006)

    it('REQ-ARC-006 setConfigPointer checks the previous version', async () => {
      expect(await store.getConfigPointer(tenant)).toBeNull();
      await expectSpurError(
        store.setConfigPointer(tenant, { version: 2, blobKey: 'b2' }, 1),
        'CONFLICT',
      );
      await store.setConfigPointer(tenant, { version: 1, blobKey: 'b1' }, null);
      await expectSpurError(
        store.setConfigPointer(tenant, { version: 1, blobKey: 'b1' }, null),
        'CONFLICT',
      );
      await store.setConfigPointer(tenant, { version: 2, blobKey: 'b2' }, 1);
      expect(await store.getConfigPointer(tenant)).toEqual({ version: 2, blobKey: 'b2' });
    });
  });
}
