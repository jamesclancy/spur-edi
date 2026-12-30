import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, inject, it } from 'vitest';
import { apiKey, appUser, membership, tenant } from '../schema/index.ts';
import { createDbClient, type DbClient } from '../src/client.ts';
import { createApiKeysRepository } from '../src/repositories/api-keys.ts';
import { withTenant } from '../src/tenant.ts';
import { migratedDatabase } from './helpers.ts';

// WP-841b (section 15 "tenancy is enforced twice", REQ-SEC-001, REQ-DB-001): the update that
// revokes a removed member's keys names its tenant itself, so it stays in one tenant even on a
// connection that row-level security does not restrict. Testcontainers PostgreSQL, migrated.

const db = await migratedDatabase();
const owner: DbClient = createDbClient(db.owner);
const app: DbClient = createDbClient(db.app);
// The test server's superuser: row-level security never applies to it, FORCE or not.
const server = inject('pg');
const superuser: DbClient = createDbClient({
  host: server.host,
  port: server.port,
  database: db.name,
  user: 'postgres',
  password: server.superuserPassword,
});
const apiKeys = createApiKeysRepository();
const AT = new Date('2026-12-29T10:00:00.000Z');

afterAll(async () => {
  await superuser.close();
  await app.close();
  await owner.close();
});

/** Tenants A and B, user U a member of both, with two live keys in A and one in B. */
async function fixture() {
  const [a, b, u] = [randomUUID(), randomUUID(), randomUUID()];
  await owner.db.insert(appUser).values({ id: u, oidcSubject: u, email: '', name: '' });
  const keys: Record<string, string[]> = { [a]: [randomUUID(), randomUUID()], [b]: [randomUUID()] };
  for (const t of [a, b]) {
    await withTenant(owner.db, t, async (tx) => {
      await tx.insert(tenant).values({
        id: t,
        slug: `t-${t.slice(0, 8)}`,
        name: 'Revoke by creator',
        settings: {},
        createdAt: AT,
      });
      await tx.insert(membership).values({ tenantId: t, userId: u, role: 'admin' });
      await tx.insert(apiKey).values(
        (keys[t] ?? []).map((id) => ({
          id,
          tenantId: t,
          name: `key ${id.slice(0, 8)}`,
          keyHash: 'scrypt$not-a-real-hash',
          scopes: ['admin'],
          createdBy: u,
        })),
      );
    });
  }
  return { a, b, u, inA: keys[a] ?? [], inB: keys[b] ?? [] };
}

/** `revoked_at` of every key `createdBy` made, in any tenant, read past RLS. */
async function revokedAtByKey(createdBy: string): Promise<Record<string, string | null>> {
  const { rows } = await superuser.db.execute(
    sql`SELECT id, revoked_at FROM api_key WHERE created_by = ${createdBy} ORDER BY id`,
  );
  return Object.fromEntries(
    rows.map((r) => [
      String(r.id),
      r.revoked_at === null ? null : new Date(r.revoked_at as string).toISOString(),
    ]),
  );
}

describe('WP-841b AC1 AC2 revokeByCreator names its tenant (section 15, REQ-SEC-001)', () => {
  it('WP-841b AC1 REQ-SEC-001 with row-level security bypassed only the named tenant keys are revoked', async () => {
    const { a, u, inA, inB } = await fixture();
    const revoked = await withTenant(superuser.db, a, async (tx) => {
      // The session bypasses RLS and sees both tenants' keys of U, with app.tenant_id set to A.
      const { rows } = await tx.execute(sql`
        SELECT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user)
                 AS bypasses,
               current_setting('app.tenant_id') AS tenant,
               (SELECT count(DISTINCT tenant_id)::int FROM api_key WHERE created_by = ${u})
                 AS tenants,
               (SELECT count(*)::int FROM api_key WHERE created_by = ${u}) AS keys`);
      expect(rows[0]).toEqual({ bypasses: true, tenant: a, tenants: 2, keys: 3 });
      return apiKeys.revokeByCreator(tx, a, u, AT);
    });
    expect(revoked.map((k) => k.after.id)).toEqual([...inA].sort());
    expect(revoked.every((k) => k.after.revokedAt?.getTime() === AT.getTime())).toBe(true);
    const after = await revokedAtByKey(u);
    for (const id of inA) expect(after[id]).toBe(AT.toISOString());
    for (const id of inB) expect(after[id]).toBeNull();
  });

  it('WP-841b AC2 REQ-SEC-001 REQ-DB-001 under RLS in tenant A a call naming tenant B revokes nothing in either', async () => {
    const { a, b, u } = await fixture();
    const before = await revokedAtByKey(u);
    expect(Object.values(before)).toEqual([null, null, null]);
    const results = await withTenant(app.db, a, async (tx) => [
      await apiKeys.revokeByCreator(tx, b, u, AT),
      await apiKeys.revokeByCreator(tx, 'not-a-uuid', u, AT),
      await apiKeys.revokeByCreator(tx, a, 'not-a-uuid', AT),
    ]);
    expect(results).toEqual([[], [], []]);
    expect(await revokedAtByKey(u)).toEqual(before);
    // Under RLS as spur_app, naming the transaction's own tenant still revokes its keys only.
    const own = await withTenant(app.db, b, (tx) => apiKeys.revokeByCreator(tx, b, u, AT));
    expect(own).toHaveLength(1);
    const after = await revokedAtByKey(u);
    expect(Object.values(after).filter((v) => v !== null)).toEqual([AT.toISOString()]);
  });
});
