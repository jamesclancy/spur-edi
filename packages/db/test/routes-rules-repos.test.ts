import { describe, expect, it } from 'vitest';
import {
  createRoutesRepository,
  type RouteRow,
  testIndicatorFromDb,
  testIndicatorToDb,
} from '../src/repositories/routes.ts';
import { createRulesRepository } from '../src/repositories/rules.ts';
import { withTenant } from '../src/tenant.ts';
import { fakeDb } from './fake-db.ts';

const T = '01940000-0000-7000-8000-000000000001';
const R = '01940000-0000-7000-8000-000000005001';
const C = '01940000-0000-7000-8000-000000004001';
const I = '01940000-0000-7000-8000-000000005101';
const O = '01940000-0000-7000-8000-000000005201';
const M = '01940000-0000-7000-8000-000000006001';
const V = '01940000-0000-7000-8000-000000006101';
const P = '01940000-0000-7000-8000-000000001001';

const route = (over: Partial<RouteRow> = {}): RouteRow => ({
  id: R,
  code: 'R1',
  name: 'Route',
  mode: 'translate',
  active: true,
  settings: {},
  inbound: [
    {
      id: I,
      channelId: C,
      editype: 'auto',
      messageType: null,
      fixedFromPartnerId: null,
      fixedToPartnerId: null,
      unknownPartnerPolicy: 'error',
      seq: 0,
    },
  ],
  outbound: [
    {
      id: O,
      channelId: C,
      editype: null,
      messageType: null,
      toPartnerId: null,
      toGroupId: null,
      testIndicator: 'T',
      envelopeProfileId: null,
      mergePolicy: { kind: 'none' },
      seq: 0,
    },
  ],
  ...over,
});
const leg = route().outbound[0] as RouteRow['outbound'][number];

describe('WP-502b routes repository', () => {
  const repo = createRoutesRepository();

  it('Q-027 the test indicator maps true, false and null to T, P and null and back', () => {
    expect([true, false, null].map(testIndicatorToDb)).toEqual(['T', 'P', null]);
    expect(['T', 'P', null, 'true', 'X'].map(testIndicatorFromDb)).toEqual([
      true,
      false,
      null,
      null,
      null,
    ]);
  });

  it('REQ-DB-001 save inserts a new route, then its legs, in one unit', async () => {
    const { db, sqlOf } = fakeDb([]);
    await withTenant(db, T, (tx) => repo.save(tx, T, route(), true));
    expect(sqlOf().map((s) => s.split(' ').slice(0, 3).join(' '))).toEqual([
      'insert into "route"',
      'insert into "route_inbound"',
      'insert into "route_outbound"',
    ]);
  });

  it('REQ-DB-001 save of an existing route updates it and replaces every leg', async () => {
    const { db, sqlOf } = fakeDb([]);
    await withTenant(db, T, (tx) => repo.save(tx, T, route({ inbound: [], outbound: [] }), false));
    expect(sqlOf().map((s) => s.split(' ').slice(0, 3).join(' '))).toEqual([
      'update "route" set',
      'delete from "route_inbound"',
      'delete from "route_outbound"',
    ]);
  });

  it('REQ-DB-004 Q-027 an invalid jsonb value or test indicator writes nothing', async () => {
    const { db, sqlOf } = fakeDb([]);
    await expect(
      withTenant(db, T, (tx) =>
        repo.save(tx, T, route({ outbound: [{ ...leg, mergePolicy: { kind: 'x' } }] }), true),
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(
      withTenant(db, T, (tx) =>
        repo.save(tx, T, route({ outbound: [{ ...leg, testIndicator: 'true' }] }), true),
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(
      withTenant(db, T, (tx) => repo.save(tx, T, route({ settings: { password: 'x' } }), true)),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(sqlOf().filter((s) => !s.startsWith('rollback'))).toEqual([]);
  });

  it('REQ-API-002 list and getMany come with legs by seq; codeTaken leaves the route out', async () => {
    const routeRow = [R, T, 'R1', 'Route', 'translate', true, {}];
    const inRow = (id: string, seq: number) => [
      id,
      T,
      R,
      C,
      'auto',
      null,
      null,
      null,
      'error',
      seq,
    ];
    const { db, sqlOf } = fakeDb([[routeRow], [inRow(O, 2), inRow(I, 1)], [], [], [[R]]]);
    await withTenant(db, T, async (tx) => {
      const [listed] = await repo.list(tx);
      expect(listed?.inbound.map((l) => l.seq)).toEqual([1, 2]);
      expect(listed?.outbound).toEqual([]);
      expect(await repo.getMany(tx, ['not-a-uuid'])).toEqual([]);
      expect(await repo.list(tx)).toEqual([]);
      expect(await repo.codeTaken(tx, 'R1', R)).toBe(true);
    });
    expect(sqlOf()[0]).toMatch(/collate "C"/);
    expect(sqlOf().at(-1)).toMatch(/"code" = \$1 and "route"."id" <> \$2/);
  });
});

describe('WP-502b rules repository', () => {
  const repo = createRulesRepository();

  it('REQ-API-002 list filters in SQL; ids that are not UUIDs match nothing', async () => {
    const { db, sqlOf, statements } = fakeDb([[]]);
    await withTenant(db, T, async (tx) => {
      const filter = {
        fromEditype: 'x12',
        fromMessageType: '850',
        mappingId: M,
        partnerId: P,
        active: true,
      };
      expect(await repo.list(tx, filter)).toEqual([]);
      expect(await repo.list(tx, { mappingId: 'x' })).toEqual([]);
      expect(await repo.list(tx, { partnerId: 'x' })).toEqual([]);
      expect(await repo.getMany(tx, ['x'])).toEqual([]);
      expect(await repo.mappingsExist(tx, ['x'])).toEqual([]);
      expect(await repo.versions(tx, ['x'])).toEqual([]);
      expect(await repo.hasPublishedVersion(tx, 'x')).toBe(false);
    });
    expect(sqlOf()).toHaveLength(1);
    expect(sqlOf()[0]).toMatch(/"priority" desc/);
    expect(statements.find((s) => s.sql.includes('priority'))?.params).toEqual(
      expect.arrayContaining(['x12', '850', M, P, true]),
    );
  });

  it('Q-027 reads mappings, versions and whether a mapping has a published one', async () => {
    const { db } = fakeDb([[[M]], [[V, M, 'published']], [[V]], []]);
    await withTenant(db, T, async (tx) => {
      expect(await repo.mappingsExist(tx, [M])).toEqual([M]);
      expect(await repo.versions(tx, [V])).toEqual([{ id: V, mappingId: M, status: 'published' }]);
      expect(await repo.hasPublishedVersion(tx, M)).toBe(true);
      expect(await repo.hasPublishedVersion(tx, M)).toBe(false);
    });
  });

  it('REQ-DB-001 insert, update and getMany write and read tenant rows', async () => {
    const row = [R, T, 'x12', '850', '', null, null, null, null, M, null, 0, true];
    const { db, sqlOf } = fakeDb([[], [], [row]]);
    const fields = {
      fromEditype: 'x12',
      fromMessageType: '850',
      alt: '',
      fromPartnerId: null,
      fromGroupId: null,
      toPartnerId: null,
      toGroupId: null,
      mappingId: M,
      pinnedVersionId: null,
      priority: 0,
      active: true,
    };
    await withTenant(db, T, async (tx) => {
      await repo.insert(tx, T, R, fields);
      await repo.update(tx, R, fields);
      expect(await repo.getMany(tx, [R])).toEqual([{ id: R, ...fields }]);
    });
    expect(sqlOf().map((s) => s.split(' ')[0])).toEqual(['insert', 'update', 'select']);
  });
});
