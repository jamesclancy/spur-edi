import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import type { Database } from '../src/client.ts';
import { createIdentityRepository } from '../src/identity.ts';

const T = '01940000-0000-7000-8000-000000000001';
const U = '01940000-0000-7000-8000-000000000101';
const dialect = new PgDialect();

/** A Database stand-in that records each statement and answers with queued rows. */
function fakeDb(answers: Record<string, unknown>[][]) {
  const statements: { sql: string; params: unknown[] }[] = [];
  const execute = async (query: SQL) => {
    const { sql, params } = dialect.sqlToQuery(query);
    statements.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
    return { rows: answers.shift() ?? [] };
  };
  const db = { execute, transaction: async (fn: (tx: unknown) => unknown) => fn({ execute }) };
  return { db: db as unknown as Database, statements };
}

describe('WP-501 identity repository statements', () => {
  it('Q-070 ensureUser and membershipsOfUser call the controlled functions', async () => {
    const { db, statements } = fakeDb([
      [{ id: U, oidc_subject: 's', email: 'e@x.test', name: 'N' }],
      [{ tenant_id: T, tenant_slug: 'acme', tenant_name: 'Acme', role: 'admin', scope: null }],
    ]);
    const repo = createIdentityRepository(db);
    expect(
      await repo.ensureUser({ id: U, oidcSubject: 's', email: 'e@x.test', name: 'N' }),
    ).toEqual({ id: U, oidcSubject: 's', email: 'e@x.test', name: 'N' });
    expect(await repo.membershipsOfUser(U)).toEqual([
      { tenantId: T, tenantSlug: 'acme', tenantName: 'Acme', role: 'admin', scope: null },
    ]);
    expect(statements.map((s) => s.sql)).toEqual([
      'SELECT * FROM spur_app_user_ensure($1::uuid, $2, $3, $4)',
      'SELECT * FROM spur_memberships_of_user($1::uuid)',
    ]);
  });

  it('REQ-SEC-005 apiKeyById parses text timestamps and returns null when missing', async () => {
    const row = { id: U, tenant_id: T, key_hash: 'h', scopes: ['viewer'], created_by: U };
    const { db } = fakeDb([[{ ...row, revoked_at: '2026-01-01 00:00:00+00' }], []]);
    const repo = createIdentityRepository(db);
    expect((await repo.apiKeyById(U))?.revokedAt).toEqual(new Date('2026-01-01T00:00:00Z'));
    expect(await repo.apiKeyById(U)).toBeNull();
  });

  it('REQ-SEC-001 tenant-scoped reads run inside withTenant', async () => {
    const { db, statements } = fakeDb([[], [{ role: 'operator' }], [], [{ role: 'boss' }]]);
    const repo = createIdentityRepository(db);
    expect(await repo.roleOf(T, U)).toBe('operator');
    expect(await repo.roleOf(T, U)).toBeNull();
    expect(statements[0]?.sql).toBe("select set_config('app.tenant_id', $1, true)");
    expect(statements[0]?.params).toEqual([T]);
  });

  it('REQ-SEC-005 touchApiKey updates at most once a minute; usersByIds skips non-UUIDs', async () => {
    const { db, statements } = fakeDb([
      [],
      [],
      [],
      [{ id: U, oidc_subject: 's', email: 'e', name: 'n' }],
    ]);
    const repo = createIdentityRepository(db);
    await repo.touchApiKey(T, U, new Date('2026-12-21T09:00:00Z'));
    expect(statements[1]?.sql).toMatch(/last_used_at <= \$\d::timestamptz - interval '1 minute'/);
    expect(await repo.usersByIds(T, ['bad'])).toEqual([]);
    expect(await repo.usersByIds(T, [U, 'bad'])).toHaveLength(1);
    expect(statements.at(-1)?.params).toEqual([`{${U}}`]);
    await repo.ping();
    expect(statements.at(-1)?.sql).toBe('SELECT 1');
  });
});
