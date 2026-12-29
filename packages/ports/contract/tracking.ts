import { randomUUID } from 'node:crypto';
import { childId } from '@spur/domain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  AckDueShard,
  Artifact,
  KeyPage,
  KeyPageRequest,
  NewArtifact,
  Run,
  RunCounterShard,
  RunCounts,
  RunListFilter,
  SideEffects,
  StatusChange,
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
 * can share one table; the cross-tenant sweeps (GSI2, GSI3, GSI5) are filtered to the test's tenant.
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

    // ----- Attempt count (CR-048)

    const counted = (id: string, stage: Artifact['stage'] = 'received', seconds = LEASE_SECONDS) =>
      store.takeLease(tenant, id, { stage, countAttempt: true }, seconds);

    it('CR-048 takeLease with countAttempt adds 1 to attempt in the same update; without it nothing changes', async () => {
      const a = await store.createArtifact(tenant, newFile());
      const first = await counted(a.id, 'received', 60);
      expect(first).toMatchObject({ status: 'processing', attempt: 1, version: 2 });
      await h.advanceSeconds(61);
      const second = await counted(a.id, 'received', 60);
      expect(second).toMatchObject({ attempt: 2, version: 3 });
      await h.advanceSeconds(61);
      const plain = await store.takeLease(tenant, a.id, { stage: 'received' }, 60);
      expect(plain).toMatchObject({ attempt: 2, version: 4 });
      expect(await store.getArtifact(tenant, a.id)).toEqual(plain);
    });

    it('CR-048 a take that fails counts nothing, and of two counting takes only the winner counts', async () => {
      const a = await store.createArtifact(tenant, newFile());
      const results = await Promise.all([counted(a.id), counted(a.id)]);
      const winners = results.filter((r) => r !== null);
      expect(winners).toMatchObject([{ attempt: 1 }]);
      expect(await counted(a.id)).toBeNull();
      expect(await counted(a.id, 'parsed')).toBeNull();
      expect(await store.getArtifact(tenant, a.id)).toEqual(winners[0]);
    });

    it('CR-048 a version conflict leaves the count unchanged', async () => {
      const a = await store.createArtifact(tenant, newFile());
      const lease = (await counted(a.id)) as Artifact;
      await expectSpurError(
        store.completeStage(tenant, a.id, {
          status: 'ok',
          stage: 'parsed',
          expectVersion: lease.version - 1,
        }),
        'CONFLICT',
      );
      await expectSpurError(
        store.transitionStatus(tenant, a.id, {
          from: 'processing',
          to: 'queued',
          expectVersion: lease.version - 1,
        }),
        'CONFLICT',
      );
      expect(await store.getArtifact(tenant, a.id)).toEqual(lease);
    });

    it('CR-048 the count survives a move back to queued and resets on a stage change', async () => {
      const a = await store.createArtifact(tenant, newFile());
      const lease = (await counted(a.id)) as Artifact;
      const back = await store.transitionStatus(tenant, a.id, {
        from: 'processing',
        to: 'queued',
        expectVersion: lease.version,
      });
      expect(back).toMatchObject({ status: 'queued', attempt: 1 });
      const again = (await counted(a.id)) as Artifact;
      expect(again.attempt).toBe(2);
      await store.completeStage(tenant, a.id, { status: 'ok', expectVersion: again.version });
      expect(await store.getArtifact(tenant, a.id)).toMatchObject({ attempt: 2 });

      const b = await store.createArtifact(tenant, newFile());
      const bLease = (await counted(b.id)) as Artifact;
      await store.completeStage(tenant, b.id, {
        status: 'ok',
        stage: 'parsed',
        expectVersion: bLease.version,
      });
      expect(await store.getArtifact(tenant, b.id)).toMatchObject({ stage: 'parsed', attempt: 0 });
    });

    it('CR-048 an operator retry resets the count', async () => {
      const a = await store.createArtifact(tenant, newFile());
      const lease = (await counted(a.id)) as Artifact;
      await store.completeStage(tenant, a.id, {
        status: 'error',
        error: { code: 'INTERNAL', message: 'x' },
        expectVersion: lease.version,
      });
      expect(await store.getArtifact(tenant, a.id)).toMatchObject({ status: 'error', attempt: 1 });
      const moved = await store.transitionStatus(tenant, a.id, {
        from: 'error',
        to: 'queued',
        runId: randomUUID(),
      });
      expect(moved).toMatchObject({ status: 'queued', attempt: 0 });
      expect(await store.getArtifact(tenant, a.id)).toEqual(moved);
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
        store.transitionStatus(tenant, a.id, {
          from: 'error',
          to: 'queued',
          expectVersion: 1,
          runId: randomUUID(),
        }),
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
        runId: randomUUID(),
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

    const countsOf = async (runId: string): Promise<RunCounts> => {
      const counts = await store.getRunCounts(tenant, runId);
      expect(await store.getRunCounts(tenant, runId, { snapshot: true })).toEqual(counts);
      return counts;
    };
    const counts = (pending: number, ok = 0, error = 0): RunCounts => ({ pending, ok, error });
    const newChildren = (parentId: string, runId: string, length: number): NewArtifact[] =>
      Array.from({ length }, (_, i) =>
        newFile({ id: childId(parentId, 'parsed', i), kind: 'document', stage: 'parsed', runId }),
      );
    const finish = async (a: Artifact, status: 'ok' | 'error' = 'ok'): Promise<void> => {
      const lease = await store.takeLease(tenant, a.id, { stage: a.stage }, LEASE_SECONDS);
      await store.completeStage(tenant, a.id, { status, expectVersion: lease?.version ?? 0 });
    };

    it('REQ-TRK-003 addRunCounts adds ok and error, never pending, on any shard', async () => {
      const runId = randomUUID();
      for (let shard = 0; shard < 16; shard++) {
        await store.addRunCounts(tenant, runId, shard as RunCounterShard, { ok: 2, error: 1 });
      }
      await store.addRunCounts(tenant, runId, 3, {});
      expect(await countsOf(runId)).toEqual(counts(0, 32, 16));
      await expectSpurError(
        store.addRunCounts(tenant, runId, 0, { pending: 1 } as { ok?: number }),
        'CONFIG_INVALID',
      );
      expect(await countsOf(randomUUID())).toEqual(counts(0));
    });

    it.each([
      ['queued', counts(1)],
      ['processing', counts(1)],
      ['ok', counts(0, 1)],
      ['error', counts(0, 0, 1)],
      ['discarded', counts(0)],
      ['superseded', counts(0)],
    ] as const)('REQ-TRK-003 an artifact created %s is counted once', async (status, expected) => {
      const root = newFile({ status });
      await store.createArtifact(tenant, root);
      expect(await countsOf(root.runId)).toEqual(expected);
      const child = newFile({ status });
      await store.writeChildren(tenant, root.id, [child]);
      expect(await countsOf(child.runId)).toEqual(expected);
    });

    it('REQ-TRK-003 status moves change the counts as CR-031 lists them', async () => {
      const at = async (
        from: NonNullable<NewArtifact['status']>,
        change: Omit<StatusChange, 'from'>,
      ): Promise<RunCounts> => {
        const a = await store.createArtifact(tenant, newFile({ status: from }));
        await store.transitionStatus(tenant, a.id, { from, ...change });
        return countsOf(a.runId);
      };
      expect(await at('queued', { to: 'processing' })).toEqual(counts(1));
      expect(await at('processing', { to: 'queued' })).toEqual(counts(1));
      expect(await at('processing', { to: 'ok' })).toEqual(counts(0, 1));
      expect(await at('processing', { to: 'error' })).toEqual(counts(0, 0, 1));
      expect(await at('processing', { to: 'discarded' })).toEqual(counts(0));
      expect(await at('queued', { to: 'discarded' })).toEqual(counts(0));
      expect(await at('error', { to: 'discarded' })).toEqual(counts(0, 0, 1));
      expect(await at('error', { to: 'superseded' })).toEqual(counts(0, 0, 1));
      expect(await at('ok', { to: 'superseded' })).toEqual(counts(0, 1));

      const failed = await leased();
      expect(await countsOf(failed.runId)).toEqual(counts(1));
      await store.completeStage(tenant, failed.id, {
        status: 'error',
        expectVersion: failed.version,
        error: { code: 'PARSE_SYNTAX', message: 'x' },
      });
      expect(await countsOf(failed.runId)).toEqual(counts(0, 0, 1));

      const skipped = await leased();
      await store.completeStage(tenant, skipped.id, {
        status: 'discarded',
        expectVersion: skipped.version,
      });
      expect(await countsOf(skipped.runId)).toEqual(counts(0));
    });

    it('REQ-TRK-003 an illegal move or a stale version changes no count', async () => {
      const queued = await store.createArtifact(tenant, newFile());
      await expectSpurError(
        store.transitionStatus(tenant, queued.id, { from: 'queued', to: 'ok' }),
        'ILLEGAL_TRANSITION',
      );
      await expectSpurError(
        store.transitionStatus(tenant, queued.id, {
          from: 'queued',
          to: 'discarded',
          expectVersion: 9,
        }),
        'CONFLICT',
      );
      const a = await leased({ runId: queued.runId });
      await expectSpurError(
        store.completeStage(tenant, a.id, { status: 'ok', expectVersion: a.version - 1 }),
        'CONFLICT',
      );
      expect(await countsOf(queued.runId)).toEqual(counts(2));
    });

    it('REQ-ENG-004 repeated and parallel creations count each artifact once', async () => {
      const runId = randomUUID();
      const root = newFile({ runId });
      await Promise.all([1, 2, 3].map(() => store.createArtifact(tenant, root)));
      await store.createArtifact(tenant, root);
      expect(await countsOf(runId)).toEqual(counts(1));

      const children = newChildren(root.id, runId, 5);
      const write = (): Promise<void> => store.writeChildren(tenant, root.id, children);
      await Promise.all([write(), write(), write()]);
      await write();
      expect(await countsOf(runId)).toEqual(counts(6));

      const child = children[0] as NewArtifact;
      const groups = [
        { parentId: root.id, children },
        { parentId: child.id, children: newChildren(child.id, runId, 3) },
      ];
      const writeGroups = (): Promise<void> => store.writeChildGroups(tenant, groups);
      await Promise.all([writeGroups(), writeGroups(), writeGroups()]);
      await writeGroups();
      expect(await countsOf(runId)).toEqual(counts(9));
      const links = await allPages((p) => store.listChildren(tenant, child.id, p));
      expect(links).toHaveLength(3);
      await store.writeChildGroups(tenant, []);
    });

    it('REQ-ENG-004 a call mixing new and existing children counts only the new ones', async () => {
      const runId = randomUUID();
      const parentId = randomUUID();
      const children = newChildren(parentId, runId, 6);
      await store.writeChildren(tenant, parentId, children.slice(0, 3));
      const done = (await store.getArtifact(tenant, children[1]?.id as string)) as Artifact;
      await finish(done);
      expect(await countsOf(runId)).toEqual(counts(2, 1));
      await store.writeChildren(tenant, parentId, children);
      expect(await countsOf(runId)).toEqual(counts(5, 1));
      expect(await store.getArtifact(tenant, done.id)).toMatchObject({ status: 'ok' });
    });

    it('REQ-TRK-003 250 children, two runs and a repeated id in one call are counted', async () => {
      const [r1, r2, r3] = [randomUUID(), randomUUID(), randomUUID()] as const;
      const p1 = randomUUID();
      const p2 = randomUUID();
      await store.writeChildren(tenant, p1, newChildren(p1, r1, 250));
      expect(await countsOf(r1)).toEqual(counts(250));
      expect(await allPages((p) => store.listChildren(tenant, p1, p))).toHaveLength(250);

      const two = newChildren(p2, r2, 150).map((c, i) => (i % 2 === 0 ? c : { ...c, runId: r3 }));
      const repeated = two[0] as NewArtifact;
      await store.writeChildren(tenant, p2, [...two, repeated]);
      expect(await countsOf(r2)).toEqual(counts(75));
      expect(await countsOf(r3)).toEqual(counts(75));
      expect(await allPages((p) => store.listChildren(tenant, p2, p))).toHaveLength(150);
    });

    it('REQ-ENG-003 two parallel completeStage calls count one outcome', async () => {
      const a = await leased();
      const complete = (status: 'ok' | 'error'): Promise<void> =>
        store.completeStage(tenant, a.id, { status, expectVersion: a.version });
      const results = await Promise.allSettled([complete('ok'), complete('error')]);
      const lost = results.filter((r) => r.status === 'rejected');
      expect(lost).toHaveLength(1);
      await expectSpurError(Promise.reject(lost[0]?.reason), 'CONFLICT');
      const { status } = (await store.getArtifact(tenant, a.id)) as Artifact;
      expect(await countsOf(a.runId)).toEqual(status === 'ok' ? counts(0, 1) : counts(0, 0, 1));
    });

    it('REQ-ENG-005 a retry moves the artifact to a new run and counts it there', async () => {
      const a = await store.createArtifact(tenant, newFile({ status: 'error' }));
      const retry = { from: 'error', to: 'queued' } as const;
      await expectSpurError(store.transitionStatus(tenant, a.id, retry), 'CONFIG_INVALID');
      await expectSpurError(
        store.transitionStatus(tenant, a.id, { ...retry, runId: a.runId }),
        'CONFIG_INVALID',
      );
      const runId = randomUUID();
      await expectSpurError(
        store.transitionStatus(tenant, a.id, { from: 'error', to: 'discarded', runId }),
        'CONFIG_INVALID',
      );
      expect(await store.getArtifact(tenant, a.id)).toEqual(a);
      expect(await countsOf(runId)).toEqual(counts(0));

      const moved = await store.transitionStatus(tenant, a.id, { ...retry, runId });
      expect(moved).toMatchObject({ status: 'queued', runId });
      expect(await store.getArtifact(tenant, a.id)).toEqual(moved);
      expect(await countsOf(runId)).toEqual(counts(1));
      await expectSpurError(
        store.transitionStatus(tenant, a.id, { ...retry, runId: randomUUID() }),
        'CONFLICT',
      );
      await finish(moved);
      expect(await countsOf(runId)).toEqual(counts(0, 1));
      expect(await countsOf(a.runId)).toEqual(counts(0, 0, 1));
    });

    it('REQ-TRK-003 an uncounted artifact changes no counts until it is retried', async () => {
      const a = await store.createArtifact(tenant, newFile({ counted: false }));
      expect(a).not.toHaveProperty('counted');
      const child = newFile({ runId: a.runId, counted: false });
      await store.writeChildren(tenant, a.id, [child]);
      expect(await countsOf(a.runId)).toEqual(counts(0));
      // The mark survives a lease, a release and a second lease.
      await store.takeLease(tenant, a.id, { stage: a.stage }, LEASE_SECONDS);
      await store.transitionStatus(tenant, a.id, { from: 'processing', to: 'queued' });
      await finish(a, 'error');
      await finish((await store.getArtifact(tenant, child.id)) as Artifact);
      expect(await store.getArtifact(tenant, a.id)).not.toHaveProperty('counted');
      expect(await countsOf(a.runId)).toEqual(counts(0));

      const runId = randomUUID();
      const retry = { from: 'error', to: 'queued', runId } as const;
      const moved = await store.transitionStatus(tenant, a.id, retry);
      expect(await countsOf(runId)).toEqual(counts(1));
      await finish(moved);
      expect(await countsOf(runId)).toEqual(counts(0, 1));
      expect(await countsOf(a.runId)).toEqual(counts(0));
    });

    it('REQ-TRK-003 200 artifacts created and completed in parallel are all counted', async () => {
      const runId = randomUUID();
      await Promise.all(
        Array.from({ length: 200 }, async () =>
          finish(await store.createArtifact(tenant, newFile({ runId }))),
        ),
      );
      expect(await countsOf(runId)).toEqual({ pending: 0, ok: 200, error: 0 });
    });

    it('REQ-TRK-003 an open run cannot complete until it is sealed', async () => {
      const input = { id: randomUUID(), trigger: 'manual', startedAt: iso(), open: true } as const;
      const run = await store.createRun(tenant, input);
      expect(run.open).toBe(true);
      expect(await store.getRun(tenant, run.id)).toEqual(run);
      const result = { status: 'ok' as const, endedAt: iso(9) };
      await expectSpurError(store.completeRun(tenant, run.id, result), 'CONFLICT');
      await store.sealRun(tenant, run.id);
      await store.sealRun(tenant, run.id);
      // A redelivered starter creates the run again; that does not reopen it.
      const sealed = await store.createRun(tenant, input);
      expect(sealed.open).toBeUndefined();
      expect(sealed.status).toBe('running');
      const done = await store.completeRun(tenant, run.id, result);
      expect(done).toMatchObject(result);
      await store.sealRun(tenant, run.id);
      expect(await store.getRun(tenant, run.id)).toEqual(done);
      await expectSpurError(
        store.completeRun(tenant, run.id, { status: 'error', endedAt: iso(10) }),
        'CONFLICT',
      );
      await expectSpurError(store.sealRun(tenant, randomUUID()), 'NOT_FOUND');
    });

    it('REQ-TRK-003 no snapshot shows zero pending while a chain of parents still runs', async () => {
      const runId = randomUUID();
      const links = 25;
      let current = await store.createArtifact(tenant, newFile({ runId }));
      let last = false;
      const seen: number[] = [];
      const watch = async (): Promise<void> => {
        while (!last) {
          const { pending } = await store.getRunCounts(tenant, runId, { snapshot: true });
          if (!last) seen.push(pending);
        }
      };
      const work = async (): Promise<void> => {
        try {
          for (let i = 0; i < links; i++) {
            const lease = await store.takeLease(tenant, current.id, { stage: current.stage }, 60);
            const [child] = newChildren(current.id, runId, 1) as [NewArtifact];
            await store.writeChildren(tenant, current.id, [child]);
            const expectVersion = lease?.version ?? 0;
            await store.completeStage(tenant, current.id, { status: 'ok', expectVersion });
            current = (await store.getArtifact(tenant, child.id)) as Artifact;
          }
        } finally {
          last = true;
        }
      };
      await Promise.all([work(), watch(), watch()]);
      expect(seen.length).toBeGreaterThan(0);
      expect(Math.min(...seen)).toBeGreaterThan(0);
      await finish(current);
      expect(await countsOf(runId)).toEqual(counts(0, links + 1));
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

    // ----- Run list (CR-033, GSI4)

    const seedRuns = async () => {
      const specs = [
        { trigger: 'schedule', routeId: 'r1', at: 0, complete: 'ok' },
        { trigger: 'manual', routeId: 'r1', at: 60, complete: 'error' },
        { trigger: 'retry', at: 120 },
        { trigger: 'schedule', routeId: 'r2', at: 180 },
        { trigger: 'resend', routeId: 'r1', at: 240, complete: 'ok' },
      ] as const;
      const runs = [];
      for (const s of specs) {
        const run = await store.createRun(tenant, {
          id: randomUUID(),
          trigger: s.trigger,
          startedAt: iso(s.at),
          ...('routeId' in s ? { routeId: s.routeId } : {}),
        });
        runs.push(
          'complete' in s
            ? await store.completeRun(tenant, run.id, {
                status: s.complete,
                endedAt: iso(s.at + 5),
              })
            : run,
        );
      }
      return runs;
    };
    const idsOf = (runs: { id: string }[]) => runs.map((r) => r.id);

    it('REQ-SEC-001 CR-033 listRuns filters by trigger, status, route and time, newest first', async () => {
      const [r0, r1, r2, r3, r4] = (await seedRuns()) as [Run, Run, Run, Run, Run];
      const list = (filter: RunListFilter) => allPages((p) => store.listRuns(tenant, filter, p));
      expect(idsOf(await list({}))).toEqual(idsOf([r4, r3, r2, r1, r0]));
      expect(idsOf(await list({ trigger: ['schedule'] }))).toEqual(idsOf([r3, r0]));
      expect(idsOf(await list({ status: ['running'] }))).toEqual(idsOf([r3, r2]));
      expect(idsOf(await list({ status: ['ok', 'error'] }))).toEqual(idsOf([r4, r1, r0]));
      expect(idsOf(await list({ routeId: 'r1' }))).toEqual(idsOf([r4, r1, r0]));
      expect(idsOf(await list({ from: iso(60), to: iso(180) }))).toEqual(idsOf([r2, r1]));
      expect(idsOf(await list({ from: iso(180) }))).toEqual(idsOf([r4, r3]));
      expect(idsOf(await list({ to: iso(60) }))).toEqual(idsOf([r0]));
      expect(
        idsOf(await list({ trigger: ['schedule', 'manual'], routeId: 'r1', from: iso(30) })),
      ).toEqual(idsOf([r1]));
      expect(await list({ from: iso(1000), to: iso(2000) })).toEqual([]);
      expect(await list({ from: iso(60), to: iso(60) })).toEqual([]);
      // Runs keep their status in the index after completeRun.
      expect((await list({ routeId: 'r1' }))[0]).toEqual(r4);
    });

    it('REQ-SEC-001 CR-033 listRuns pages with limit and cursor and never lists another tenant', async () => {
      const runs = await seedRuns();
      const other = randomUUID();
      await store.createRun(other, { id: randomUUID(), trigger: 'manual', startedAt: iso(30) });
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await store.listRuns(
          tenant,
          {},
          { limit: 2, ...(cursor === undefined ? {} : { cursor }) },
        );
        expect(page.items.length).toBeLessThanOrEqual(2);
        seen.push(...idsOf(page.items));
        cursor = page.cursor;
        pages += 1;
      } while (cursor !== undefined && pages < 10);
      expect(cursor).toBeUndefined();
      expect(seen).toEqual(idsOf(runs).reverse());
      const filtered = await store.listRuns(tenant, { trigger: ['schedule'] }, { limit: 1 });
      expect(filtered.items).toHaveLength(1);
      expect(filtered.cursor).toBeDefined();
      const rest = await allPages((p) =>
        store.listRuns(tenant, { trigger: ['schedule'] }, { ...p, cursor: filtered.cursor }),
      );
      expect(idsOf([...filtered.items, ...rest])).toEqual(idsOf([runs[3], runs[0]] as Run[]));
      expect((await allPages((p) => store.listRuns(other, {}, p))).map((r) => r.tenantId)).toEqual([
        other,
      ]);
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
        bytes: 0,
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
        size: 10,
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

    it('CR-040 REQ-TRK-002 addMergeMember adds the member size to the batch bytes once', async () => {
      const mergeKey = `mk-${randomUUID()}`;
      const batchId = randomUUID();
      await store.openMergeBatch(tenant, mergeKey, { batchId });
      const members = [10, 20, 30].map((size) => ({
        mergeKey,
        batchId,
        artifactId: randomUUID(),
        ref: { key: 'chunk.cdx', offset: 0, length: 4 },
        size,
      }));
      for (const m of members) await store.addMergeMember(tenant, m);
      expect(await store.getMergeBatch(tenant, mergeKey, batchId)).toMatchObject({
        memberCount: 3,
        bytes: 60,
      });
      const first = members[0] as (typeof members)[number];
      await store.addMergeMember(tenant, first);
      await store.addMergeMember(tenant, { ...first, size: 999 });
      expect(await store.getMergeBatch(tenant, mergeKey, batchId)).toMatchObject({
        memberCount: 3,
        bytes: 60,
      });
      const listed = await allPages((p) => store.listMergeMembers(tenant, mergeKey, batchId, p));
      expect(listed.map((m) => m.size).sort((a, b) => a - b)).toEqual([10, 20, 30]);

      await store.closeMergeBatch(tenant, mergeKey, batchId, 'flushing');
      await expectSpurError(
        store.addMergeMember(tenant, { ...first, artifactId: randomUUID(), size: 40 }),
        'CONFLICT',
      );
      expect(await store.getMergeBatch(tenant, mergeKey, batchId)).toMatchObject({
        status: 'flushing',
        memberCount: 3,
        bytes: 60,
      });
    });

    it('CR-040 REQ-CON-003 addMergeMember rejects a size that is not a non-negative integer', async () => {
      const mergeKey = `mk-${randomUUID()}`;
      const batchId = randomUUID();
      await store.openMergeBatch(tenant, mergeKey, { batchId });
      for (const size of [-1, 1.5, Number.NaN]) {
        await expectSpurError(
          store.addMergeMember(tenant, {
            mergeKey,
            batchId,
            artifactId: randomUUID(),
            ref: { key: 'chunk.cdx' },
            size,
          }),
          'CONFIG_INVALID',
        );
      }
      expect(await store.getMergeBatch(tenant, mergeKey, batchId)).toMatchObject({
        memberCount: 0,
        bytes: 0,
      });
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

    it('CR-040 REQ-CNT-001 a range of n returns the first value and the next single allocation takes first plus n', async () => {
      await store.allocateCounter(tenant, 'po', { artifactId: randomUUID(), callIndex: 0 });
      const artifactId = randomUUID();
      const first = await store.allocateCounterRange(tenant, 'po', { artifactId, callIndex: 0 }, 5);
      expect(first).toBe(2n);
      expect(await store.getCounter(tenant, 'po')).toBe(6n);
      expect(
        await store.allocateCounter(tenant, 'po', { artifactId: randomUUID(), callIndex: 0 }),
      ).toBe(first + 5n);
      expect(
        await store.allocateCounterRange(tenant, 'fresh', { artifactId, callIndex: 0 }, 1),
      ).toBe(1n);
      expect(await store.getCounter(tenant, 'fresh')).toBe(1n);
      // A range is one allocation entry whose value is its first value.
      const listed = await store.listCounterAllocations(tenant, artifactId);
      expect(listed.sort((a, b) => a.key.localeCompare(b.key))).toEqual([
        { artifactId, key: 'fresh', callIndex: 0, value: 1n },
        { artifactId, key: 'po', callIndex: 0, value: 2n },
      ]);
    });

    it('CR-040 REQ-CNT-001 a repeated range with the same owner returns its first value and takes nothing', async () => {
      const owner = { artifactId: randomUUID(), callIndex: 3 };
      const first = await store.allocateCounterRange(tenant, 'inv', owner, 10);
      expect(first).toBe(1n);
      expect(await store.allocateCounterRange(tenant, 'inv', owner, 10)).toBe(first);
      expect(await store.getCounter(tenant, 'inv')).toBe(10n);
      await expectSpurError(store.allocateCounterRange(tenant, 'inv', owner, 11), 'CONFLICT');
      await expectSpurError(store.allocateCounterRange(tenant, 'inv', owner, 1), 'CONFLICT');
      expect(await store.getCounter(tenant, 'inv')).toBe(10n);
      // Another call index of the same artifact is another owner.
      expect(await store.allocateCounterRange(tenant, 'inv', { ...owner, callIndex: 4 }, 2)).toBe(
        11n,
      );
    });

    it('CR-040 REQ-CNT-001 concurrent ranges never overlap and their union is contiguous', async () => {
      await store.resetCounter(tenant, 'gs', 41n);
      // Random sizes from 1 to 50: the property holds for any sizes.
      const sizes = Array.from({ length: 20 }, () => 1 + Math.floor(Math.random() * 50));
      const firsts = await Promise.all(
        sizes.map((count, i) =>
          store.allocateCounterRange(
            tenant,
            'gs',
            { artifactId: randomUUID(), callIndex: i % 3 },
            count,
          ),
        ),
      );
      const ranges = firsts
        .map((first, i) => ({ first, count: BigInt(sizes[i] as number) }))
        .sort((a, b) => (a.first < b.first ? -1 : 1));
      let next = 42n;
      for (const r of ranges) {
        expect(r.first).toBe(next);
        next += r.count;
      }
      const total = sizes.reduce((sum, n) => sum + n, 0);
      expect(await store.getCounter(tenant, 'gs')).toBe(41n + BigInt(total));
    });

    it('CR-040 REQ-CON-003 a count that is not an integer from 1 to 100,000 is CONFIG_INVALID and takes nothing', async () => {
      await store.allocateCounter(tenant, 'unh', { artifactId: randomUUID(), callIndex: 0 });
      const artifactId = randomUUID();
      for (const [i, count] of [0, 1.5, 100_001, -3, Number.NaN].entries()) {
        await expectSpurError(
          store.allocateCounterRange(tenant, 'unh', { artifactId, callIndex: i }, count),
          'CONFIG_INVALID',
        );
      }
      expect(await store.getCounter(tenant, 'unh')).toBe(1n);
      expect(await store.listCounterAllocations(tenant, artifactId)).toEqual([]);
      expect(
        await store.allocateCounterRange(tenant, 'unh', { artifactId, callIndex: 9 }, 100_000),
      ).toBe(2n);
      expect(await store.getCounter(tenant, 'unh')).toBe(100_001n);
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

    // ----- Atomic state increments (CR-095)

    it('CR-095 case 1 the first increment creates the entry with version 1 and the TTL', async () => {
      expect(await store.incrementState(tenant, 'rl', 'k', { by: 3, ttlSeconds: 120 })).toEqual({
        incremented: true,
        value: 3,
      });
      expect(await store.getState(tenant, 'rl', 'k')).toEqual({
        namespace: 'rl',
        key: 'k',
        value: 3,
        version: 1,
        expiresAt: iso(120),
      });
    });

    it('CR-095 case 2 increments add up and the TTL slides to the last one', async () => {
      await store.incrementState(tenant, 'rl', 'k', { by: 1, ttlSeconds: 60 });
      await h.advanceSeconds(10);
      await store.incrementState(tenant, 'rl', 'k', { by: 2, ttlSeconds: 60 });
      await h.advanceSeconds(10);
      expect(await store.incrementState(tenant, 'rl', 'k', { by: 5, ttlSeconds: 60 })).toEqual({
        incremented: true,
        value: 8,
      });
      expect(await store.getState(tenant, 'rl', 'k')).toMatchObject({
        value: 8,
        version: 3,
        expiresAt: iso(60),
      });
      // Past the expiry the entry is gone, and the next increment starts afresh.
      await h.advanceSeconds(61);
      expect(await store.getState(tenant, 'rl', 'k')).toBeNull();
      expect(await store.incrementState(tenant, 'rl', 'k', { by: 1, ttlSeconds: 60 })).toEqual({
        incremented: true,
        value: 1,
      });
    });

    it('CR-095 case 3 an increment that would pass max is refused and writes nothing', async () => {
      await store.incrementState(tenant, 'rl', 'k', { by: 4, max: 5, ttlSeconds: 60 });
      const before = await store.getState(tenant, 'rl', 'k');
      await h.advanceSeconds(5);
      expect(
        await store.incrementState(tenant, 'rl', 'k', { by: 2, max: 5, ttlSeconds: 60 }),
      ).toEqual({ incremented: false });
      expect(await store.getState(tenant, 'rl', 'k')).toEqual(before);
      expect(
        await store.incrementState(tenant, 'rl', 'new', { by: 2, max: 1, ttlSeconds: 60 }),
      ).toEqual({ incremented: false });
      expect(await store.getState(tenant, 'rl', 'new')).toBeNull();
    });

    it('CR-095 case 4 an increment that lands exactly on max is accepted', async () => {
      await store.incrementState(tenant, 'rl', 'k', { by: 3, max: 5, ttlSeconds: 60 });
      expect(
        await store.incrementState(tenant, 'rl', 'k', { by: 2, max: 5, ttlSeconds: 60 }),
      ).toEqual({ incremented: true, value: 5 });
    });

    it.each([
      [50, 20],
      [50, 100],
    ])(
      'CR-095 case 5 %i parallel increments with max %i give exactly min(N, M) successes',
      async (n, m) => {
        const answers = await Promise.all(
          Array.from({ length: n }, () =>
            store.incrementState(tenant, 'rl', 'burst', { by: 1, max: m, ttlSeconds: 60 }),
          ),
        );
        const accepted = answers.filter((a) => a.incremented);
        expect(accepted).toHaveLength(Math.min(n, m));
        expect(await store.getState(tenant, 'rl', 'burst')).toMatchObject({
          value: Math.min(n, m),
        });
      },
    );

    it('CR-095 case 5b a parallel burst on an expired but present entry starts it afresh exactly', async () => {
      await store.incrementState(tenant, 'rl', 'stale', { by: 7, ttlSeconds: 60 });
      // Past the TTL; DynamoDB may not have removed the item yet.
      await h.advanceSeconds(61);
      const answers = await Promise.all(
        Array.from({ length: 30 }, () =>
          store.incrementState(tenant, 'rl', 'stale', { by: 1, max: 20, ttlSeconds: 60 }),
        ),
      );
      const values = answers.flatMap((a) => (a.incremented ? [a.value] : [])).sort((a, b) => a - b);
      expect(values).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      expect(await store.getState(tenant, 'rl', 'stale')).toMatchObject({ value: 20 });
    });

    it('CR-095 case 6 the accepted values of a parallel burst are exactly 1 to min(N, M)', async () => {
      const answers = await Promise.all(
        Array.from({ length: 30 }, () =>
          store.incrementState(tenant, 'rl', 'seq', { by: 1, max: 25, ttlSeconds: 60 }),
        ),
      );
      const values = answers.flatMap((a) => (a.incremented ? [a.value] : [])).sort((a, b) => a - b);
      expect(values).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    });

    it('CR-095 case 7 a JSON entry is CONFLICT for incrementState; putState replaces a counter', async () => {
      await store.putState(tenant, { namespace: 'rl', key: 'json', value: { a: 1 } }, null);
      await expectSpurError(
        store.incrementState(tenant, 'rl', 'json', { by: 1, ttlSeconds: 60 }),
        'CONFLICT',
      );
      expect(await store.getState(tenant, 'rl', 'json')).toMatchObject({
        value: { a: 1 },
        version: 1,
      });
      await store.incrementState(tenant, 'rl', 'c', { by: 1, ttlSeconds: 60 });
      await store.incrementState(tenant, 'rl', 'c', { by: 1, ttlSeconds: 60 });
      const replaced = await store.putState(tenant, { namespace: 'rl', key: 'c', value: 'x' }, 2);
      expect(replaced).toMatchObject({ value: 'x', version: 3 });
      expect(await store.getState(tenant, 'rl', 'c')).toMatchObject({ value: 'x', version: 3 });
    });

    it('CR-095 case 8 increments never reach another tenant', async () => {
      const other = randomUUID();
      await store.incrementState(tenant, 'rl', 'k', { by: 2, ttlSeconds: 60 });
      expect(await store.getState(other, 'rl', 'k')).toBeNull();
      expect(await store.incrementState(other, 'rl', 'k', { by: 1, ttlSeconds: 60 })).toEqual({
        incremented: true,
        value: 1,
      });
      expect(await store.getState(tenant, 'rl', 'k')).toMatchObject({ value: 2 });
    });

    it.each([
      ['by 0', 'rl', { by: 0, ttlSeconds: 60 }],
      ['by negative', 'rl', { by: -1, ttlSeconds: 60 }],
      ['by fractional', 'rl', { by: 1.5, ttlSeconds: 60 }],
      ['max negative', 'rl', { by: 1, max: -1, ttlSeconds: 60 }],
      ['ttlSeconds 0', 'rl', { by: 1, ttlSeconds: 0 }],
      ['an empty namespace', '', { by: 1, ttlSeconds: 60 }],
      ['a namespace with #', 'r#l', { by: 1, ttlSeconds: 60 }],
    ])('CR-095 case 9 %s is CONFIG_INVALID', async (_, namespace, options) => {
      await expectSpurError(
        store.incrementState(tenant, namespace, 'k', options),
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

    // ----- Acknowledgement state (REQ-ACK-003, REQ-ACK-004, CR-034)

    const sentFile = (overrides: Partial<NewArtifact> = {}): NewArtifact =>
      newFile({ direction: 'out', stage: 'sent', status: 'ok', toPartnerId: 'p1', ...overrides });
    const dueIn = async (bucket: string): Promise<string[]> => {
      const found: Artifact[] = [];
      for (let shard = 0; shard < 8; shard++) {
        found.push(...(await allPages((p) => store.listAckDue(bucket, shard as AckDueShard, p))));
      }
      return found.filter((a) => a.tenantId === tenant).map((a) => a.id);
    };
    const ackRejected = { code: 'ACK_REJECTED', message: 'Partner rejected 1 of 1 sets' } as const;

    it('REQ-ACK-003 CR-034 updateAckState takes none to accepted on an ok file and leaves the rest', async () => {
      const a = await store.createArtifact(tenant, sentFile());
      expect(a.ackState).toBe('none');
      await h.advanceSeconds(5);
      const next = await store.updateAckState(tenant, a.id, { from: ['none'], to: 'accepted' });
      expect(next).toMatchObject({
        status: 'ok',
        stage: 'sent',
        runId: a.runId,
        attempt: a.attempt,
        ackState: 'accepted',
        version: a.version + 1,
        updatedAt: iso(),
      });
      expect(next.error).toBeUndefined();
      expect(await store.getArtifact(tenant, a.id)).toEqual(next);
      expect(await countsOf(a.runId)).toEqual(counts(0, 1));
    });

    it('REQ-ACK-004 CR-034 expected to overdue leaves GSI2, and a repeat is CONFLICT', async () => {
      const due = iso(3600);
      const bucket = due.slice(0, 13).replace(/[-T]/g, '');
      const a = await store.createArtifact(
        tenant,
        sentFile({ ackState: 'expected', ackDueAt: due }),
      );
      expect(await dueIn(bucket)).toEqual([a.id]);
      const next = await store.updateAckState(tenant, a.id, { from: ['expected'], to: 'overdue' });
      expect(next).toMatchObject({ ackState: 'overdue', ackDueAt: due, version: a.version + 1 });
      expect(await dueIn(bucket)).toEqual([]);
      await expectSpurError(
        store.updateAckState(tenant, a.id, { from: ['expected'], to: 'overdue' }),
        'CONFLICT',
      );
      expect(await store.getArtifact(tenant, a.id)).toEqual(next);
      expect(await countsOf(a.runId)).toEqual(counts(0, 1));
    });

    it('REQ-ACK-003 CR-034 rejected sets an ACK_REJECTED error, and a later accept removes it', async () => {
      const a = await store.createArtifact(tenant, sentFile({ ackState: 'expected' }));
      const rejected = await store.updateAckState(tenant, a.id, {
        from: ['expected'],
        to: 'rejected',
        error: ackRejected,
      });
      expect(rejected).toMatchObject({ status: 'ok', ackState: 'rejected', error: ackRejected });
      const accepted = await store.updateAckState(tenant, a.id, {
        from: ['rejected'],
        to: 'accepted',
        expectVersion: rejected.version,
      });
      expect(accepted).toMatchObject({ status: 'ok', ackState: 'accepted' });
      expect(accepted.error).toBeUndefined();
      expect(await countsOf(a.runId)).toEqual(counts(0, 1));
    });

    it('REQ-ACK-003 CR-034 a move away from rejected keeps an unrelated error', async () => {
      const a = await leased({ direction: 'out' });
      const parseError = { code: 'PARSE_SYNTAX', message: 'Bad separator' } as const;
      await store.completeStage(tenant, a.id, {
        status: 'error',
        expectVersion: a.version,
        error: parseError,
      });
      const rejected = await store.updateAckState(tenant, a.id, { from: ['none'], to: 'rejected' });
      expect(rejected).toMatchObject({ status: 'error', ackState: 'rejected', error: parseError });
      const partial = await store.updateAckState(tenant, a.id, {
        from: ['rejected'],
        to: 'partial',
      });
      expect(partial).toMatchObject({ status: 'error', ackState: 'partial', error: parseError });
      expect(await countsOf(a.runId)).toEqual(counts(0, 0, 1));
    });

    it('REQ-ACK-003 CR-034 updateAckState guards from, version, the move table and its input', async () => {
      const a = await store.createArtifact(tenant, sentFile({ ackState: 'expected' }));
      await expectSpurError(
        store.updateAckState(tenant, a.id, { from: ['none'], to: 'accepted' }),
        'CONFLICT',
      );
      await expectSpurError(
        store.updateAckState(tenant, a.id, {
          from: ['expected'],
          to: 'accepted',
          expectVersion: a.version + 1,
        }),
        'CONFLICT',
      );
      for (const to of ['expected', 'none'] as const) {
        await expectSpurError(
          store.updateAckState(tenant, a.id, {
            from: ['expected'],
            to: to as unknown as 'accepted',
          }),
          'ILLEGAL_TRANSITION',
        );
      }
      await expectSpurError(
        store.updateAckState(tenant, a.id, {
          from: ['expected'],
          to: 'partial',
          error: ackRejected,
        }),
        'CONFIG_INVALID',
      );
      expect(await store.getArtifact(tenant, a.id)).toEqual(a);
      const accepted = await store.updateAckState(tenant, a.id, {
        from: ['expected'],
        to: 'accepted',
      });
      await expectSpurError(
        store.updateAckState(tenant, a.id, { from: ['accepted'], to: 'overdue' }),
        'ILLEGAL_TRANSITION',
      );
      await expectSpurError(
        store.updateAckState(tenant, randomUUID(), { from: ['none'], to: 'accepted' }),
        'NOT_FOUND',
      );
      expect(await store.getArtifact(tenant, a.id)).toEqual(accepted);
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

    // ----- GSI5, the queued safety net (CR-035)

    /** Ids of this tenant's items listed by `listStaleQueued`, over all 16 shards. */
    const staleQueued = async (before: string, limit = 50, of = tenant): Promise<string[]> => {
      const ids: string[] = [];
      for (let shard = 0; shard < 16; shard++) {
        let cursor: string | undefined;
        do {
          const page = await store.listStaleQueued(shard as RunCounterShard, before, {
            limit,
            ...(cursor === undefined ? {} : { cursor }),
          });
          ids.push(...page.items.filter((i) => i.tenantId === of).map((i) => i.id));
          cursor = page.cursor;
        } while (cursor !== undefined);
      }
      return ids;
    };

    it('CR-035 REQ-TRK-001 listStaleQueued lists a queued item only when its last write is before the cut-off', async () => {
      const a = await store.createArtifact(tenant, newFile());
      expect(await staleQueued(iso(-1))).toEqual([]);
      expect(await staleQueued(iso())).toEqual([]);
      expect(await staleQueued(iso(1))).toEqual([a.id]);
    });

    it('CR-035 REQ-ENG-003 takeLease removes an item from GSI5 and a move back to queued lists it with the new time', async () => {
      const a = await store.createArtifact(tenant, newFile());
      await h.advanceSeconds(10);
      const lease = await store.takeLease(tenant, a.id, { stage: a.stage }, LEASE_SECONDS);
      expect(lease).not.toBeNull();
      expect(await staleQueued(iso(1))).toEqual([]);
      await h.advanceSeconds(10);
      await store.transitionStatus(tenant, a.id, {
        from: 'processing',
        to: 'queued',
        expectVersion: (lease as Artifact).version,
      });
      // Listed with the time of the move, not of the create.
      expect(await staleQueued(iso())).toEqual([]);
      expect(await staleQueued(iso(1))).toEqual([a.id]);

      const b = await leased();
      await store.completeStage(tenant, b.id, {
        status: 'error',
        expectVersion: b.version,
        error: { code: 'CHANNEL_UNREACHABLE', message: 'timeout' },
      });
      await h.advanceSeconds(10);
      expect(await staleQueued(iso(1))).toEqual([a.id]);
      await store.transitionStatus(tenant, b.id, {
        from: 'error',
        to: 'queued',
        runId: randomUUID(),
      });
      expect(await staleQueued(iso())).toEqual([a.id]);
      expect((await staleQueued(iso(1))).sort()).toEqual([a.id, b.id].sort());
    });

    it('CR-035 REQ-TRK-001 listStaleQueued never lists ok, error, discarded, superseded or processing items', async () => {
      const finished = async (status: 'ok' | 'error'): Promise<Artifact> => {
        const a = await leased();
        await store.completeStage(tenant, a.id, {
          status,
          expectVersion: a.version,
          ...(status === 'error' ? { error: { code: 'INTERNAL', message: 'x' } } : {}),
        });
        return a;
      };
      await finished('ok');
      const failed = await finished('error');
      await store.transitionStatus(tenant, failed.id, { from: 'error', to: 'superseded' });
      await finished('error');
      const dropped = await store.createArtifact(tenant, newFile());
      await store.transitionStatus(tenant, dropped.id, { from: 'queued', to: 'discarded' });
      await leased();
      await h.advanceSeconds(LEASE_SECONDS + 10);
      expect(await staleQueued(iso())).toEqual([]);
    });

    it('CR-035 Q-294 a counted: false file is not listed at translated and is listed at enveloped', async () => {
      const out = { kind: 'file', direction: 'out', counted: false } as const;
      await store.createArtifact(tenant, newFile({ ...out, stage: 'translated' }));
      const merged = await store.createArtifact(tenant, newFile({ ...out, stage: 'enveloped' }));
      await h.advanceSeconds(5);
      expect(await staleQueued(iso())).toEqual([merged.id]);
    });

    it('CR-035 REQ-TRK-001 listStaleQueued lists items of every tenant with their tenantId', async () => {
      const other = randomUUID();
      const a = await store.createArtifact(tenant, newFile());
      const b = await store.createArtifact(other, newFile());
      await h.advanceSeconds(1);
      expect(await staleQueued(iso())).toEqual([a.id]);
      expect(await staleQueued(iso(), 50, other)).toEqual([b.id]);
    });

    it('CR-035 REQ-CON-003 listStaleQueued rejects a shard outside 0..15 and a cut-off that is not ISO 8601 UTC', async () => {
      for (const shard of [-1, 16, 1.5]) {
        await expectSpurError(
          store.listStaleQueued(shard as RunCounterShard, iso()),
          'CONFIG_INVALID',
        );
      }
      for (const before of ['yesterday', '2026-12-24T10:00:00+01:00', '2026-12-24']) {
        await expectSpurError(store.listStaleQueued(0, before), 'CONFIG_INVALID');
      }
    });

    it('CR-035 REQ-TRK-003 paging listStaleQueued with a cursor returns every item once', async () => {
      // 40 items over 16 shards: some shard holds three or more, so pages of 2 need a cursor.
      const ids: string[] = [];
      for (let n = 0; n < 40; n++) ids.push((await store.createArtifact(tenant, newFile())).id);
      await h.advanceSeconds(1);
      const listed = await staleQueued(iso(), 2);
      expect(listed).toHaveLength(ids.length);
      expect([...listed].sort()).toEqual([...ids].sort());
    });

    // ----- GSI5, merge batch files waiting for their flush (CR-036)

    /** Ids of this tenant's items listed by `listStaleMergeFiles`, over all 16 shards. */
    const staleMergeFiles = async (before: string, limit = 50, of = tenant): Promise<string[]> => {
      const ids: string[] = [];
      for (let shard = 0; shard < 16; shard++) {
        let cursor: string | undefined;
        do {
          const page = await store.listStaleMergeFiles(shard as RunCounterShard, before, {
            limit,
            ...(cursor === undefined ? {} : { cursor }),
          });
          ids.push(...page.items.filter((i) => i.tenantId === of).map((i) => i.id));
          cursor = page.cursor;
        } while (cursor !== undefined);
      }
      return ids;
    };
    const batchFile = (overrides: Partial<NewArtifact> = {}): NewArtifact =>
      newFile({
        kind: 'file',
        direction: 'out',
        stage: 'translated',
        counted: false,
        ...overrides,
      });

    it('CR-036 REQ-TRK-001 listStaleMergeFiles lists a waiting batch file only when its last write is before the cut-off', async () => {
      const a = await store.createArtifact(tenant, batchFile());
      expect(await staleMergeFiles(iso(-1))).toEqual([]);
      expect(await staleMergeFiles(iso())).toEqual([]);
      expect(await staleMergeFiles(iso(1))).toEqual([a.id]);
    });

    it('CR-036 Q-294 a batch file is never listed by listStaleQueued, a merged file at enveloped and a counted item never by listStaleMergeFiles', async () => {
      const file = await store.createArtifact(tenant, batchFile());
      const merged = await store.createArtifact(tenant, batchFile({ stage: 'enveloped' }));
      const counted = await store.createArtifact(
        tenant,
        newFile({ kind: 'file', direction: 'out', stage: 'translated' }),
      );
      const inbound = await store.createArtifact(tenant, newFile());
      await h.advanceSeconds(5);
      expect(await staleMergeFiles(iso())).toEqual([file.id]);
      expect((await staleQueued(iso())).sort()).toEqual([merged.id, counted.id, inbound.id].sort());
    });

    it('CR-036 REQ-ENG-003 takeLease removes a batch file from the merge family and a move back to queued lists it with the new time', async () => {
      const a = await store.createArtifact(tenant, batchFile());
      await h.advanceSeconds(10);
      const lease = await store.takeLease(tenant, a.id, { stage: 'translated' }, LEASE_SECONDS);
      expect(lease).not.toBeNull();
      expect(await staleMergeFiles(iso(1))).toEqual([]);
      await h.advanceSeconds(10);
      const back = await store.transitionStatus(tenant, a.id, {
        from: 'processing',
        to: 'queued',
        expectVersion: (lease as Artifact).version,
      });
      expect(await staleMergeFiles(iso())).toEqual([]);
      expect(await staleMergeFiles(iso(1))).toEqual([a.id]);
      expect(await staleQueued(iso(1))).toEqual([]);

      // An expired lease taken again and released the same way.
      const again = await store.takeLease(tenant, a.id, { stage: 'translated' }, LEASE_SECONDS);
      expect(again?.version).toBe(back.version + 1);
      await h.advanceSeconds(LEASE_SECONDS + 10);
      expect(await staleMergeFiles(iso())).toEqual([]);
      await store.transitionStatus(tenant, a.id, {
        from: 'processing',
        to: 'queued',
        expectVersion: (again as Artifact).version,
      });
      expect(await staleMergeFiles(iso(1))).toEqual([a.id]);

      for (const status of ['ok', 'error'] as const) {
        const b = await store.createArtifact(tenant, batchFile());
        const held = await store.takeLease(tenant, b.id, { stage: 'translated' }, LEASE_SECONDS);
        await store.completeStage(tenant, b.id, {
          status,
          expectVersion: (held as Artifact).version,
          ...(status === 'error' ? { error: { code: 'INTERNAL', message: 'x' } } : {}),
        });
      }
      await h.advanceSeconds(LEASE_SECONDS + 10);
      expect(await staleMergeFiles(iso())).toEqual([a.id]);
      expect(await staleQueued(iso())).toEqual([]);
    });

    it('CR-036 REQ-TRK-001 listStaleMergeFiles lists items of every tenant with their tenantId', async () => {
      const other = randomUUID();
      const a = await store.createArtifact(tenant, batchFile());
      const b = await store.createArtifact(other, batchFile());
      await h.advanceSeconds(1);
      expect(await staleMergeFiles(iso())).toEqual([a.id]);
      expect(await staleMergeFiles(iso(), 50, other)).toEqual([b.id]);
      const found: Artifact[] = [];
      for (let shard = 0; shard < 16; shard++) {
        const items = await allPages((p) =>
          store.listStaleMergeFiles(shard as RunCounterShard, iso(), p),
        );
        found.push(...items.filter((i) => i.id === a.id || i.id === b.id));
      }
      expect(Object.fromEntries(found.map((i) => [i.id, i.tenantId]))).toEqual({
        [a.id]: tenant,
        [b.id]: other,
      });
    });

    it('CR-036 REQ-CON-003 listStaleMergeFiles rejects a shard outside 0..15 and a cut-off that is not ISO 8601 UTC', async () => {
      for (const shard of [-1, 16, 1.5]) {
        await expectSpurError(
          store.listStaleMergeFiles(shard as RunCounterShard, iso()),
          'CONFIG_INVALID',
        );
      }
      for (const before of ['yesterday', '2026-12-24T10:00:00+01:00', '2026-12-24']) {
        await expectSpurError(store.listStaleMergeFiles(0, before), 'CONFIG_INVALID');
      }
    });

    it('CR-036 REQ-TRK-003 paging listStaleMergeFiles with a cursor returns every item once', async () => {
      const ids: string[] = [];
      for (let n = 0; n < 40; n++) ids.push((await store.createArtifact(tenant, batchFile())).id);
      await h.advanceSeconds(1);
      const listed = await staleMergeFiles(iso(), 2);
      expect(listed).toHaveLength(ids.length);
      expect([...listed].sort()).toEqual([...ids].sort());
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
