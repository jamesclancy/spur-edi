import { describe, expect, it } from 'vitest';
import { createChannelsRepository } from '../src/repositories/channels.ts';
import { createPartnersRepository } from '../src/repositories/partners.ts';
import { withTenant } from '../src/tenant.ts';
import { fakeDb } from './fake-db.ts';

const T = '01940000-0000-7000-8000-000000000001';
const P = '01940000-0000-7000-8000-000000001001';
const I = '01940000-0000-7000-8000-000000001101';
const G = '01940000-0000-7000-8000-000000002001';
const E = '01940000-0000-7000-8000-000000003001';
const C = '01940000-0000-7000-8000-000000004001';
const PAGE = { offset: 50, limit: 51 };

const partnerRow = [P, T, 'SELF', 'Self', true, true, 60, {}];
const partnerFields = {
  code: 'SELF',
  name: 'Self',
  isSelf: true,
  active: true,
  ackSlaMinutes: 60,
  attributes: {},
};
const channelFields = {
  code: 'OUT',
  name: 'Out',
  direction: 'out',
  type: 'fake',
  settings: { folder: 'x' },
  scheduleCron: null,
  timezone: 'UTC',
  filenameTemplate: null,
  archive: false,
  active: true,
};

describe('WP-502 partners repository', () => {
  const repo = createPartnersRepository();

  it('REQ-API-002 list filters, orders by code and pages in SQL', async () => {
    const { db, sqlOf, statements } = fakeDb([[partnerRow], [[I, T, P, 'x12', 'ZZ', 'self']]]);
    const filter = { search: ' 5% ', active: true, isSelf: false, groupId: G };
    const rows = await withTenant(db, T, (tx) => repo.list(tx, filter, PAGE));
    expect(rows).toEqual([
      {
        id: P,
        ...partnerFields,
        identifiers: [{ id: I, standard: 'x12', qualifier: 'ZZ', value: 'self' }],
      },
    ]);
    expect(sqlOf()[0]).toMatch(/ilike .* exists \(.*collate "C" asc.* limit \$\d+ offset \$\d+$/);
    const listed = statements.find((s) => s.sql.includes('ilike'));
    expect(listed?.params).toEqual(expect.arrayContaining(['%5\\%%', G, 51, 50]));
  });

  it('REQ-SEC-001 ids that are not UUIDs match nothing and run no statement', async () => {
    const { db, sqlOf } = fakeDb([]);
    await withTenant(db, T, async (tx) => {
      expect(await repo.list(tx, { groupId: 'x' }, PAGE)).toEqual([]);
      expect(await repo.getMany(tx, ['x'])).toEqual([]);
      expect(await repo.getGroups(tx, ['x'])).toEqual([]);
      expect(await repo.groupsOf(tx, ['x'])).toEqual([]);
      expect(await repo.getProfiles(tx, ['x'])).toEqual([]);
      expect(await repo.profilesOf(tx, ['x'])).toEqual([]);
      expect(await repo.identifiersTaken(tx, [], null)).toEqual([]);
    });
    expect(sqlOf()).toEqual([]);
  });

  it('REQ-API-004 codeTaken and identifiersTaken leave the record itself out', async () => {
    const wanted = { standard: 'x12', qualifier: 'ZZ', value: 'v' };
    const { db, sqlOf } = fakeDb([[[P]], [], [], [['x12', 'ZZ', 'v']]]);
    await withTenant(db, T, async (tx) => {
      expect(await repo.codeTaken(tx, 'SELF', null)).toBe(true);
      expect(await repo.codeTaken(tx, 'SELF', P)).toBe(false);
      expect(await repo.groupCodeTaken(tx, 'G', G)).toBe(false);
      expect(await repo.identifiersTaken(tx, [wanted], P)).toEqual([wanted]);
    });
    expect(sqlOf()[0]).not.toContain('<>');
    expect(sqlOf()[1]).toContain('"partner"."id" <> $2');
    expect(sqlOf()[3]).toContain('"partner_id" <> $1');
  });

  it('REQ-ACK-004 the default SLA is the tenant setting, else 24 hours', async () => {
    const { db } = fakeDb([[[{ defaultAckSlaMinutes: 30 }]], [[{}]], []]);
    await withTenant(db, T, async (tx) => {
      expect(await repo.defaultAckSlaMinutes(tx, T)).toBe(30);
      expect(await repo.defaultAckSlaMinutes(tx, T)).toBe(1440);
      expect(await repo.defaultAckSlaMinutes(tx, T)).toBe(1440);
    });
  });

  it('REQ-DB-001 insert, update, delete and replaceIdentifiers write the expected rows', async () => {
    const { db, sqlOf, statements } = fakeDb((sql) => (sql.startsWith('select "id"') ? [[I]] : []));
    const kept = { id: I, standard: 'x12', qualifier: 'ZZ', value: 'v' };
    await withTenant(db, T, async (tx) => {
      await repo.insert(tx, T, P, partnerFields);
      await repo.update(tx, P, partnerFields);
      await repo.replaceIdentifiers(tx, T, P, [kept, { ...kept, id: E, value: 'w' }]);
      await repo.replaceIdentifiers(tx, T, P, []);
      await repo.delete(tx, P);
    });
    const verbs = sqlOf().map((s) => s.split(' ').slice(0, 3).join(' '));
    expect(verbs).toEqual([
      'insert into "partner"',
      'update "partner" set',
      'select "id" from',
      'delete from "partner_identifier"',
      'insert into "partner_identifier"',
      'select "id" from',
      'delete from "partner_identifier"',
      'delete from "partner_identifier"',
      'delete from "partner"',
    ]);
    const added = statements.find((s) => s.sql.startsWith('insert into "partner_identifier"'));
    expect(added?.params).toContain(E);
    expect(added?.params).not.toContain(I);
  });

  it('Q-074 references names every kind of record that uses the partner', async () => {
    const all = fakeDb(() => [[1]]);
    expect(await withTenant(all.db, T, (tx) => repo.references(tx, P))).toEqual([
      'routes',
      'translation rules',
      'groups',
      'envelope profiles',
    ]);
    const none = fakeDb(() => []);
    expect(await withTenant(none.db, T, (tx) => repo.references(tx, P))).toEqual([]);
  });

  it('CR-024 groups come with their members, or none', async () => {
    const row = [G, T, 'TRADING', 'Trading'];
    const { db } = fakeDb([[row], [[G, P]], [row], [], [row], [[G, P]], []]);
    const group = { id: G, code: 'TRADING', name: 'Trading', memberIds: [P] };
    await withTenant(db, T, async (tx) => {
      expect(await repo.listGroups(tx, 'trad', PAGE)).toEqual([group]);
      expect(await repo.getGroups(tx, [G])).toEqual([{ ...group, memberIds: [] }]);
      expect(await repo.groupsOf(tx, [P])).toEqual([group]);
      expect(await repo.listGroups(tx, null, PAGE)).toEqual([]);
    });
  });

  it('REQ-DB-001 saveGroup replaces the members; envelope profiles are written and read', async () => {
    const { db, sqlOf } = fakeDb((sql) =>
      sql.startsWith('select') ? [[E, P, 'x12', { editype: 'x12' }]] : [],
    );
    const group = { id: G, code: 'G', name: 'G', memberIds: [P] };
    const fields = { partnerId: P, editype: 'x12', settings: { editype: 'x12' } };
    await withTenant(db, T, async (tx) => {
      await repo.saveGroup(tx, T, group, true);
      await repo.saveGroup(tx, T, { ...group, memberIds: [] }, false);
      await repo.insertProfile(tx, T, E, fields);
      await repo.updateProfile(tx, E, fields);
      expect(await repo.getProfiles(tx, [E])).toEqual([{ id: E, ...fields }]);
      expect(await repo.profilesOf(tx, [P])).toEqual([{ id: E, ...fields }]);
    });
    expect(sqlOf().map((s) => s.split(' ')[0])).toEqual([
      ...['insert', 'insert', 'update', 'delete'],
      ...['insert', 'update', 'select', 'select'],
    ]);
  });
});

describe('WP-502 channels repository', () => {
  const repo = createChannelsRepository();
  const row = [
    ...[C, T, 'OUT', 'Out', 'out', 'fake', { folder: 'x' }],
    ...['ref', null, 'UTC', null, false, true],
  ];

  it('REQ-SEC-001 list, getMany and codeTaken read the tenant rows', async () => {
    const { db, sqlOf } = fakeDb([[row], [], [row], [[C]], []]);
    await withTenant(db, T, async (tx) => {
      expect(await repo.list(tx, 'out')).toEqual([{ id: C, ...channelFields, secretRef: 'ref' }]);
      expect(await repo.list(tx, null)).toEqual([]);
      expect(await repo.getMany(tx, ['x'])).toEqual([]);
      expect(await repo.getMany(tx, [C, 'x'])).toHaveLength(1);
      expect(await repo.codeTaken(tx, 'OUT', null)).toBe(true);
      expect(await repo.codeTaken(tx, 'OUT', C)).toBe(false);
    });
    expect(sqlOf()[0]).toContain('"channel"."direction" = $1');
    expect(sqlOf()[1]).not.toContain('where');
  });

  it('REQ-DB-004 insert and update parse the settings; only setSecretRef writes the ref', async () => {
    const { db, statements } = fakeDb([]);
    const parsed: unknown[] = [];
    const parser = {
      parse: (type: string, settings: unknown) => {
        parsed.push([type, settings]);
        return { folder: 'parsed' };
      },
    };
    await withTenant(db, T, async (tx) => {
      await repo.insert(tx, T, C, channelFields, parser);
      await repo.update(tx, C, channelFields, parser);
      await repo.setSecretRef(tx, C, 'channel/ref');
    });
    expect(parsed).toEqual(Array(2).fill(['fake', { folder: 'x' }]));
    const [update, ref] = statements.filter((s) => s.sql.startsWith('update'));
    expect(JSON.stringify(update?.params)).toContain('parsed');
    expect(update?.sql).not.toContain('secret_ref');
    expect(ref).toMatchObject({
      sql: 'update "channel" set "secret_ref" = $1 where "channel"."id" = $2',
      params: ['channel/ref', C],
    });
  });
});
