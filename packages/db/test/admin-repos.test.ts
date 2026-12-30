import { describe, expect, it } from 'vitest';
import { createApiKeysRepository } from '../src/repositories/api-keys.ts';
import { createAuditRepository } from '../src/repositories/audit.ts';
import { createMembersRepository, LAST_ADMIN_MESSAGE } from '../src/repositories/members.ts';
import { withTenant } from '../src/tenant.ts';
import { fakeDb } from './fake-db.ts';

const T = '01940000-0000-7000-8000-000000000001';
const U = '01940000-0000-7000-8000-000000000101';
const V = '01940000-0000-7000-8000-000000000102';
const K = '01940000-0000-7000-8000-000000001301';
const AT = new Date('2026-12-21T09:00:00.000Z');

describe('WP-505 members repository', () => {
  it('REQ-API-002 list pages by user id with one extra row for hasNextPage', async () => {
    const { db, sqlOf, statements } = fakeDb([
      [
        [U, 'admin', null],
        [V, 'viewer', null],
      ],
    ]);
    const repo = createMembersRepository(db);
    const page = await withTenant(db, T, (tx) => repo.list(tx, 1, U));
    expect(page).toEqual({ items: [{ userId: U, role: 'admin', scope: null }], hasNextPage: true });
    expect(sqlOf()[0]).toMatch(
      /where "membership"."user_id" > \$1 order by "membership"."user_id" asc limit \$2/,
    );
    expect(statements.at(-2)?.params).toEqual([U, 2]);
  });

  it('REQ-SEC-001 get, upsert and the email lookup', async () => {
    const { db, sqlOf } = fakeDb([[[U, 'developer', null]], [[V]], [], [{ id: U }]]);
    const repo = createMembersRepository(db);
    await withTenant(db, T, async (tx) => {
      expect(await repo.get(tx, U)).toEqual({ userId: U, role: 'developer', scope: null });
      expect(await repo.get(tx, 'not-a-uuid')).toBeNull();
      await repo.upsert(tx, T, { userId: U, role: 'viewer' });
    });
    expect(await repo.userIdsByEmail('a@b.test')).toEqual([U]);
    expect(sqlOf()[1]).toMatch(
      /^select "user_id" from "membership" where \("membership"."tenant_id" = \$1 and "membership"."role" = \$2\) order by "membership"."user_id" asc for update$/,
    );
    expect(sqlOf()[2]).toMatch(
      /^insert into "membership" .* on conflict \("tenant_id","user_id"\) do update set "role" = \$4/,
    );
    expect(sqlOf()[3]).toBe('SELECT id FROM spur_app_user_ids_by_email($1)');
  });

  it('Q-833 REQ-SEC-001 upsert refuses to demote the last admin and writes nothing', async () => {
    const { db, sqlOf } = fakeDb([[[U]]]);
    const repo = createMembersRepository(db);
    await expect(
      withTenant(db, T, (tx) => repo.upsert(tx, T, { userId: U, role: 'operator' })),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID', message: LAST_ADMIN_MESSAGE });
    expect(sqlOf().some((q) => q.startsWith('insert'))).toBe(false);
  });

  it('Q-833 CR-090 upsert to admin takes no lock and first checks the member has no scope', async () => {
    const { db, sqlOf } = fakeDb([[], []]);
    const repo = createMembersRepository(db);
    await withTenant(db, T, (tx) => repo.upsert(tx, T, { userId: U, role: 'admin' }));
    expect(sqlOf()).toHaveLength(2);
    expect(sqlOf()[0]).toMatch(
      /^select "user_id" from "membership" where .*"scope" is not null\)$/,
    );
    expect(sqlOf()[1]).toMatch(/^insert into "membership"/);
  });

  it('WP-803 AC1 REQ-API-013 remove locks the admin rows, then the target row, then deletes it', async () => {
    const { db, sqlOf, statements } = fakeDb([[[U], [V]], [[V, 'viewer', null]], []]);
    const repo = createMembersRepository(db);
    const before = await withTenant(db, T, (tx) => repo.remove(tx, T, V));
    expect(before).toEqual({ userId: V, role: 'viewer', scope: null });
    expect(sqlOf()[0]).toMatch(
      /"membership"."role" = \$2\) order by "membership"."user_id" asc for update$/,
    );
    expect(sqlOf()[1]).toMatch(
      /^select "user_id", "role", "scope" from "membership" where .* for update$/,
    );
    expect(sqlOf()[2]).toMatch(/^delete from "membership" where/);
    expect(statements.at(-2)?.params).toEqual([T, V]);
  });

  it('WP-803 AC4 remove of a non-member or a malformed id returns null and deletes nothing', async () => {
    const { db, sqlOf } = fakeDb([[[U]], []]);
    const repo = createMembersRepository(db);
    await withTenant(db, T, async (tx) => {
      expect(await repo.remove(tx, T, V)).toBeNull();
      expect(await repo.remove(tx, T, 'not-a-uuid')).toBeNull();
    });
    expect(sqlOf().some((q) => q.startsWith('delete'))).toBe(false);
  });

  it('WP-803 AC2 #359 remove refuses the last admin with the last-admin message', async () => {
    const { db, sqlOf } = fakeDb([[[U]], [[U, 'admin', null]]]);
    const repo = createMembersRepository(db);
    await expect(withTenant(db, T, (tx) => repo.remove(tx, T, U))).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: LAST_ADMIN_MESSAGE,
    });
    expect(sqlOf().some((q) => q.startsWith('delete'))).toBe(false);
  });

  it('WP-841b AC3 AC4 REQ-SEC-005 lockMember reads the member row for share, naming its tenant', async () => {
    const { db, sqlOf, statements } = fakeDb([[[V, 'admin', null]], []]);
    const repo = createMembersRepository(db);
    await withTenant(db, T, async (tx) => {
      expect(await repo.lockMember(tx, T, V)).toEqual({ userId: V, role: 'admin', scope: null });
      expect(await repo.lockMember(tx, T, U)).toBeNull();
    });
    expect(sqlOf()).toHaveLength(2);
    expect(sqlOf()[0]).toMatch(
      /^select "user_id", "role", "scope" from "membership" where \("membership"."tenant_id" = \$1 and "membership"."user_id" = \$2\) for share$/,
    );
    expect(statements.at(-2)?.params).toEqual([T, U]);
  });

  it('WP-841b AC2 REQ-SEC-001 lockMember with a malformed tenant id or user id returns null and reads nothing', async () => {
    const { db, sqlOf } = fakeDb([]);
    const repo = createMembersRepository(db);
    await withTenant(db, T, async (tx) => {
      expect(await repo.lockMember(tx, 'not-a-uuid', V)).toBeNull();
      expect(await repo.lockMember(tx, T, 'not-a-uuid')).toBeNull();
    });
    expect(sqlOf()).toEqual([]);
  });

  it('CR-039 REQ-SEC-013 refreshProfile goes through the security-definer function', async () => {
    const { db, sqlOf, statements } = fakeDb([[]]);
    const repo = createMembersRepository(db);
    await repo.refreshProfile('sub-1', 'Ada@X.test', 'Ada');
    expect(sqlOf()[0]).toBe('SELECT spur_app_user_refresh_profile($1, $2, $3)');
    expect(statements.at(-1)?.params).toEqual(['sub-1', 'Ada@X.test', 'Ada']);
  });

  it('REQ-API-002 list ignores a cursor that is not a UUID', async () => {
    const { db, sqlOf } = fakeDb([[]]);
    const repo = createMembersRepository(db);
    expect(await withTenant(db, T, (tx) => repo.list(tx, 50, 'x'))).toEqual({
      items: [],
      hasNextPage: false,
    });
    expect(sqlOf()[0]).not.toMatch(/where/);
  });
});

describe('WP-505 api key repository', () => {
  const row = [K, 'ci', ['viewer'], U, null, null];

  it('REQ-SEC-005 list, insert and get never select the hash', async () => {
    const { db, sqlOf } = fakeDb([[row], [row], [row]]);
    const repo = createApiKeysRepository();
    await withTenant(db, T, async (tx) => {
      expect(await repo.list(tx)).toHaveLength(1);
      const inserted = await repo.insert(tx, {
        id: K,
        tenantId: T,
        name: 'ci',
        keyHash: 'scrypt$x',
        scopes: ['viewer'],
        createdBy: U,
      });
      expect(inserted).toMatchObject({ id: K, name: 'ci', revokedAt: null });
      expect(await repo.get(tx, K)).toMatchObject({ id: K });
      expect(await repo.get(tx, 'nope')).toBeNull();
    });
    for (const s of sqlOf())
      expect(s.replace(/insert into .* values .* returning/, '')).not.toMatch(/key_hash/);
  });

  it('REQ-SEC-005 revoke sets revoked_at only when it is not set', async () => {
    const { db, sqlOf } = fakeDb([[], [[K, 'ci', ['viewer'], U, null, AT.toISOString()]]]);
    const repo = createApiKeysRepository();
    const after = await withTenant(db, T, async (tx) => {
      expect(await repo.revoke(tx, 'nope', AT)).toBeNull();
      return repo.revoke(tx, K, AT);
    });
    expect(after?.id).toBe(K);
    expect(sqlOf()[0]).toMatch(
      /update "api_key" set "revoked_at" = \$1 where \("api_key"."id" = \$2 and "api_key"."revoked_at" is null\)/,
    );
  });

  it('WP-841 AC1 REQ-SEC-005 revokeByCreator revokes the live keys of one creator in one update, without the hash', async () => {
    const K2 = '01940000-0000-7000-8000-000000001302';
    const { db, sqlOf, statements } = fakeDb([
      [
        [K2, 'b', ['admin'], V, AT.toISOString(), AT.toISOString()],
        [K, 'a', ['viewer'], V, null, AT.toISOString()],
      ],
    ]);
    const repo = createApiKeysRepository();
    const revoked = await withTenant(db, T, async (tx) => {
      expect(await repo.revokeByCreator(tx, T, 'not-a-uuid', AT)).toEqual([]);
      return repo.revokeByCreator(tx, T, V, AT);
    });
    // In key id order; the before image is the row as it was: live, the rest unchanged.
    expect(revoked.map((r) => r.after.id)).toEqual([K, K2]);
    expect(revoked[0]).toEqual({
      before: {
        id: K,
        name: 'a',
        scopes: ['viewer'],
        createdBy: V,
        lastUsedAt: null,
        revokedAt: null,
      },
      after: {
        id: K,
        name: 'a',
        scopes: ['viewer'],
        createdBy: V,
        lastUsedAt: null,
        revokedAt: AT,
      },
    });
    expect(revoked[1]?.before.lastUsedAt).toEqual(AT);
    expect(sqlOf()).toHaveLength(1);
    expect(sqlOf()[0]).toMatch(
      /^update "api_key" set "revoked_at" = \$1 where \("api_key"."tenant_id" = \$2 and "api_key"."created_by" = \$3 and "api_key"."revoked_at" is null\) returning /,
    );
    expect(sqlOf()[0]).not.toMatch(/key_hash/);
    expect(statements.at(-2)?.params).toEqual([AT.toISOString(), T, V]);
  });

  it('WP-841b AC1 REQ-SEC-001 section 15 revokeByCreator names its tenant in the update, besides RLS', async () => {
    const { db, sqlOf, statements } = fakeDb([[]]);
    const repo = createApiKeysRepository();
    expect(await withTenant(db, T, (tx) => repo.revokeByCreator(tx, T, V, AT))).toEqual([]);
    expect(sqlOf()).toHaveLength(1);
    expect(sqlOf()[0]).toMatch(/ where \("api_key"."tenant_id" = \$2 and /);
    expect(statements.at(-2)?.params).toEqual([AT.toISOString(), T, V]);
  });

  it('WP-841b AC2 REQ-SEC-001 REQ-DB-001 revokeByCreator with a malformed tenant id or user id revokes nothing', async () => {
    const { db, sqlOf } = fakeDb([]);
    const repo = createApiKeysRepository();
    await withTenant(db, T, async (tx) => {
      expect(await repo.revokeByCreator(tx, 'not-a-uuid', V, AT)).toEqual([]);
      expect(await repo.revokeByCreator(tx, T, 'not-a-uuid', AT)).toEqual([]);
      expect(await repo.revokeByCreator(tx, '', '', AT)).toEqual([]);
    });
    expect(sqlOf()).toEqual([]);
  });
});

describe('WP-505 audit read side', () => {
  it('REQ-SEC-008 list filters on every field and pages by at then id, newest first', async () => {
    const event = [U, T, U, 'setRole', 'membership', V, null, { role: 'viewer' }, AT];
    const { db, sqlOf, statements } = fakeDb([[event, event]]);
    const repo = createAuditRepository(db);
    const page = await repo.list(
      T,
      { entityType: 'membership', entityId: V, actorId: U, action: 'setRole', from: AT, to: AT },
      1,
      { at: AT, id: V },
    );
    expect(page.hasNextPage).toBe(true);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ action: 'setRole', entityId: V, at: AT });
    const text = sqlOf()[0] ?? '';
    for (const column of ['entity_type', 'entity_id', 'actor_id', 'action']) {
      expect(text).toContain(`"audit_event"."${column}" = `);
    }
    expect(text).toMatch(/"audit_event"."at" >= .* "audit_event"."at" <= /);
    expect(text).toMatch(/order by "audit_event"."at" desc, "audit_event"."id" desc limit/);
    expect(statements.find((s) => /from "audit_event"/.test(s.sql))?.params.at(-1)).toBe(2);
  });

  it('REQ-SEC-008 list without a filter has no where clause', async () => {
    const { db, sqlOf } = fakeDb([[]]);
    const page = await createAuditRepository(db).list(T, {}, 50, null);
    expect(page).toEqual({ items: [], hasNextPage: false });
    expect(sqlOf()[0]).not.toMatch(/ where /);
  });
});
