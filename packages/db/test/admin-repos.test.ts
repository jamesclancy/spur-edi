import { drizzle } from 'drizzle-orm/node-postgres';
import { describe, expect, it } from 'vitest';
import * as schema from '../schema/index.ts';
import type { Database } from '../src/client.ts';
import { createApiKeysRepository } from '../src/repositories/api-keys.ts';
import { createAuditRepository } from '../src/repositories/audit.ts';
import { createMembersRepository } from '../src/repositories/members.ts';
import { withTenant } from '../src/tenant.ts';

const T = '01940000-0000-7000-8000-000000000001';
const U = '01940000-0000-7000-8000-000000000101';
const V = '01940000-0000-7000-8000-000000000102';
const K = '01940000-0000-7000-8000-000000001301';
const AT = new Date('2026-12-21T09:00:00.000Z');

/**
 * A node-postgres client stand-in: records each statement and answers with queued rows, as
 * arrays when Drizzle asks for array rows. `begin`, `commit` and `set_config` get no rows.
 */
function fakeDb(answers: unknown[][]) {
  const statements: { sql: string; params: unknown[] }[] = [];
  const query = async (
    q: string | { text: string; values?: unknown[]; rowMode?: string },
    v?: unknown[],
  ) => {
    const text = typeof q === 'string' ? q : q.text;
    statements.push({
      sql: text.replace(/\s+/g, ' ').trim(),
      params: (typeof q === 'string' ? undefined : q.values) ?? v ?? [],
    });
    if (/^(begin|commit|rollback|select set_config)/i.test(text)) return { rows: [], fields: [] };
    const rows = answers.shift() ?? [];
    return { rows, fields: [] };
  };
  const db = drizzle({ client: { query } as never, schema }) as unknown as Database;
  const sqlOf = () =>
    statements.map((s) => s.sql).filter((s) => !/^(begin|commit|select set_config)/i.test(s));
  return { db, statements, sqlOf };
}

describe('WP-505 members repository', () => {
  it('REQ-API-002 list pages by user id with one extra row for hasNextPage', async () => {
    const { db, sqlOf, statements } = fakeDb([
      [
        [U, 'admin'],
        [V, 'viewer'],
      ],
    ]);
    const repo = createMembersRepository(db);
    const page = await withTenant(db, T, (tx) => repo.list(tx, 1, U));
    expect(page).toEqual({ items: [{ userId: U, role: 'admin' }], hasNextPage: true });
    expect(sqlOf()[0]).toMatch(
      /where "membership"."user_id" > \$1 order by "membership"."user_id" asc limit \$2/,
    );
    expect(statements.at(-2)?.params).toEqual([U, 2]);
  });

  it('REQ-SEC-001 get, upsert and the email lookup', async () => {
    const { db, sqlOf } = fakeDb([[[U, 'developer']], [], [{ id: U }]]);
    const repo = createMembersRepository(db);
    await withTenant(db, T, async (tx) => {
      expect(await repo.get(tx, U)).toEqual({ userId: U, role: 'developer' });
      expect(await repo.get(tx, 'not-a-uuid')).toBeNull();
      await repo.upsert(tx, T, { userId: U, role: 'viewer' });
    });
    expect(await repo.userIdsByEmail('a@b.test')).toEqual([U]);
    expect(sqlOf()[1]).toMatch(
      /^insert into "membership" .* on conflict \("tenant_id","user_id"\) do update set "role" = \$4/,
    );
    expect(sqlOf()[2]).toBe('SELECT id FROM spur_app_user_ids_by_email($1)');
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
