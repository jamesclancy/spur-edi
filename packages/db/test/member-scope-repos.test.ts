import { describe, expect, it } from 'vitest';
import { createIdentityRepository } from '../src/identity.ts';
import { createInvitationsRepository } from '../src/repositories/invitations.ts';
import {
  createMembersRepository,
  normalizeScope,
  SCOPE_ROLE_MESSAGE,
} from '../src/repositories/members.ts';
import { createPartnersRepository } from '../src/repositories/partners.ts';
import { withTenant } from '../src/tenant.ts';
import { fakeDb } from './fake-db.ts';

// CR-090, REQ-SEC-015 (WP-807): the scope writes and reads of the members, invitations,
// identity and partners repositories, statement by statement over the fake client. The same
// paths run against Postgres in membership-scope.int.test.ts.

const T = '01940000-0000-7000-8000-000000000001';
const U = '01940000-0000-7000-8000-000000000101';
const P1 = '01940000-0000-7000-8000-00000000f001';
const P2 = '01940000-0000-7000-8000-00000000f002';
const G = '01940000-0000-7000-8000-00000000f0a1';
const AT = new Date('2026-12-30T09:00:00.000Z');

describe('CR-090 WP-807 members repository scopes', () => {
  it('REQ-SEC-015 WP-807 AC1 normalizeScope lower-cases, keeps the first of each id and fills both lists', () => {
    expect(normalizeScope({ partnerIds: [P1.toUpperCase(), P1, P2] })).toEqual({
      partnerIds: [P1, P2],
      partnerGroupIds: [],
    });
    expect(normalizeScope({ partnerGroupIds: [G] })).toEqual({
      partnerIds: [],
      partnerGroupIds: [G],
    });
  });

  it('REQ-SEC-015 WP-807 AC1 setScope locks the row, stores the normalised scope and returns the before row', async () => {
    const { db, sqlOf, statements } = fakeDb([[[U, 'operator', null]], []]);
    const repo = createMembersRepository(db);
    const before = await withTenant(db, T, (tx) =>
      repo.setScope(tx, T, U, { partnerIds: [P1.toUpperCase()], partnerGroupIds: [G, G] }),
    );
    expect(before).toEqual({ userId: U, role: 'operator', scope: null });
    expect(sqlOf()[0]).toMatch(
      /^select "user_id", "role", "scope" from "membership" .* for update$/,
    );
    expect(sqlOf()[1]).toMatch(/^update "membership" set "scope" = \$1/);
    expect(statements.at(-2)?.params[0]).toBe(
      JSON.stringify({ partnerIds: [P1], partnerGroupIds: [G] }),
    );
  });

  it('REQ-SEC-015 WP-807 AC1 setScope with null clears the scope, even of a developer', async () => {
    const stored = { partnerIds: [P1] };
    const { db, sqlOf, statements } = fakeDb([[[U, 'developer', stored]], []]);
    const repo = createMembersRepository(db);
    const before = await withTenant(db, T, (tx) => repo.setScope(tx, T, U, null));
    expect(before).toEqual({ userId: U, role: 'developer', scope: stored });
    expect(sqlOf()[1]).toMatch(/^update "membership" set "scope" = \$1/);
    expect(statements.at(-2)?.params[0]).toBeNull();
  });

  it('REQ-SEC-015 WP-807 AC1 setScope refuses an Admin or Developer and writes nothing', async () => {
    for (const role of ['admin', 'developer']) {
      const { db, sqlOf } = fakeDb([[[U, role, null]]]);
      const repo = createMembersRepository(db);
      await expect(
        withTenant(db, T, (tx) => repo.setScope(tx, T, U, { partnerIds: [P1] })),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID', message: SCOPE_ROLE_MESSAGE });
      expect(sqlOf().some((q) => q.startsWith('update'))).toBe(false);
    }
  });

  it('REQ-SEC-001 WP-807 AC1 setScope of a non-member or a malformed id is null and writes nothing', async () => {
    const { db, sqlOf } = fakeDb([[]]);
    const repo = createMembersRepository(db);
    await withTenant(db, T, async (tx) => {
      expect(await repo.setScope(tx, T, 'not-a-uuid', null)).toBeNull();
      expect(await repo.setScope(tx, T, U, null)).toBeNull();
    });
    expect(sqlOf()).toHaveLength(1);
  });

  it('REQ-SEC-015 REQ-SEC-001 WP-807 AC1 checkScope reports unknown ids and counts partners reached through groups', async () => {
    const { db, sqlOf } = fakeDb([[[P1]], [[G]], [[P1], [P2]]]);
    const repo = createMembersRepository(db);
    const check = await withTenant(db, T, (tx) =>
      repo.checkScope(tx, { partnerIds: [P1, P2, 'bad'], partnerGroupIds: [G.toUpperCase()] }),
    );
    expect(check).toEqual({ unknownPartnerIds: [P2, 'bad'], unknownGroupIds: [], partners: 2 });
    expect(sqlOf()[2]).toMatch(/^select distinct "partner_id" from "partner_group_member"/);
  });

  it('REQ-SEC-015 WP-807 AC1 checkScope with no valid id reads nothing', async () => {
    const { db, sqlOf } = fakeDb([]);
    const repo = createMembersRepository(db);
    const check = await withTenant(db, T, (tx) =>
      repo.checkScope(tx, { partnerIds: ['bad'], partnerGroupIds: [] }),
    );
    expect(check).toEqual({ unknownPartnerIds: ['bad'], unknownGroupIds: [], partners: 0 });
    expect(sqlOf()).toEqual([]);
  });

  it('REQ-SEC-015 WP-807 AC4 upsert stores a given scope with the row; an absent one is left unchanged', async () => {
    const given = fakeDb([[], [], []]);
    await withTenant(given.db, T, (tx) =>
      createMembersRepository(given.db).upsert(tx, T, {
        userId: U,
        role: 'viewer',
        scope: { partnerIds: [P1] },
      }),
    );
    const insert = given.sqlOf().find((q) => q.startsWith('insert')) ?? '';
    expect(insert).toMatch(/do update set "role" = \$\d+, "scope" = \$\d+/);
    const absent = fakeDb([[], []]);
    await withTenant(absent.db, T, (tx) =>
      createMembersRepository(absent.db).upsert(tx, T, { userId: U, role: 'viewer' }),
    );
    const plain = absent.sqlOf().find((q) => q.startsWith('insert')) ?? '';
    expect(plain).toMatch(/do update set "role" = \$\d+$/);
  });

  it('REQ-SEC-015 WP-807 a stored scope that cannot be read fails the read, never widens it', async () => {
    const { db } = fakeDb([[[U, 'viewer', { partnerIds: ['not-a-uuid'] }]]]);
    await expect(
      withTenant(db, T, (tx) => createMembersRepository(db).get(tx, U)),
    ).rejects.toThrow();
  });
});

describe('CR-090 WP-807 invitation and identity scopes', () => {
  const row = (scope: unknown) => [
    U,
    T,
    'scoped@example.test',
    'viewer',
    scope,
    U,
    AT,
    AT,
    null,
    null,
    null,
  ];

  it('REQ-SEC-015 WP-807 AC4 insert stores the scope normalised; none is stored as null', async () => {
    const stored = { partnerIds: [P1], partnerGroupIds: [] };
    const { db, statements } = fakeDb([[row(stored)], [row(null)]]);
    const repo = createInvitationsRepository(db);
    const base = {
      id: U,
      tenantId: T,
      email: 'scoped@example.test',
      role: 'viewer' as const,
      tokenHash: 'h',
      invitedBy: U,
      createdAt: AT,
      expiresAt: AT,
    };
    await withTenant(db, T, async (tx) => {
      expect(
        (await repo.insert(tx, { ...base, scope: { partnerIds: [P1.toUpperCase()] } })).scope,
      ).toEqual(stored);
      expect((await repo.insert(tx, base)).scope).toBeNull();
    });
    const inserts = statements.filter((s) => s.sql.startsWith('insert'));
    expect(inserts[0]?.params).toContain(JSON.stringify(stored));
    expect(inserts[1]?.params).toContain(null);
  });

  it('REQ-SEC-015 WP-807 AC4 accept copies the invitation scope to the new membership and returns it', async () => {
    const scope = { partnerIds: [P1], partnerGroupIds: [] };
    const later = new Date(AT.getTime() + 60_000);
    const pendingRow = [
      U,
      T,
      'scoped@example.test',
      'viewer',
      scope,
      U,
      AT,
      later,
      null,
      null,
      null,
    ];
    const acceptedRow = [U, T, 'scoped@example.test', 'viewer', scope, U, AT, later, AT, U, null];
    const { db, statements } = fakeDb([
      [pendingRow],
      [],
      [['viewer', scope]],
      [acceptedRow],
      [['acme', 'Acme']],
    ]);
    const repo = createInvitationsRepository(db);
    const done = await withTenant(db, T, (tx) => repo.accept(tx, U, 'h', U, AT));
    expect(done).toMatchObject({ role: 'viewer', scope, tenantSlug: 'acme' });
    const insert = statements.find((s) => s.sql.startsWith('insert into "membership"'));
    expect(insert?.sql).toMatch(/"scope"/);
    expect(insert?.params).toContain(JSON.stringify(scope));
  });

  it('REQ-SEC-015 WP-807 AC1 membershipsOfUser returns each membership scope for me', async () => {
    const scope = { partnerIds: [P1] };
    const execute = async () => ({
      rows: [{ tenant_id: T, tenant_slug: 'acme', tenant_name: 'Acme', role: 'viewer', scope }],
    });
    const db = { execute } as never;
    expect(await createIdentityRepository(db).membershipsOfUser(U)).toEqual([
      { tenantId: T, tenantSlug: 'acme', tenantName: 'Acme', role: 'viewer', scope },
    ]);
  });

  it('REQ-SEC-015 WP-807 AC2 the partners list with an empty or malformed id filter reads nothing', async () => {
    const { db, sqlOf } = fakeDb([]);
    const repo = createPartnersRepository();
    await withTenant(db, T, async (tx) => {
      expect(await repo.list(tx, { partnerIds: [] }, { offset: 0, limit: 5 })).toEqual([]);
      expect(await repo.list(tx, { partnerIds: ['bad'] }, { offset: 0, limit: 5 })).toEqual([]);
    });
    expect(sqlOf()).toEqual([]);
  });
});
