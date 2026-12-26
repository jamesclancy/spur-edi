import { randomUUID } from 'node:crypto';
import type { Role } from '@spur/domain';
import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { appUser, membership, tenant } from '../schema/index.ts';
import { createDbClient, type DbClient } from '../src/client.ts';
import { createMembersRepository } from '../src/repositories/members.ts';
import { withTenant } from '../src/tenant.ts';
import { migratedDatabase } from './helpers.ts';

// Follow-up of WP-606b and Q-833 (spec owner decision 2026-12-26): no membership change may
// leave a tenant without an admin, else `create-tenant` could make an outside user its first
// admin. Runs as spur_app under row-level security, on a migrated Testcontainers PostgreSQL.

const db = await migratedDatabase();
const owner: DbClient = createDbClient(db.owner);
const app: DbClient = createDbClient({ ...db.app, max: 4 });
const members = createMembersRepository(app.db);

afterAll(async () => {
  await app.close();
  await owner.close();
});

/** A new tenant with one user per given role; returns the tenant id and the user ids. */
async function tenantWith(...roles: Role[]) {
  const tenantId = randomUUID();
  const users = roles.map(() => randomUUID());
  await owner.db
    .insert(appUser)
    .values(users.map((id) => ({ id, oidcSubject: id, email: '', name: '' })));
  await withTenant(owner.db, tenantId, async (tx) => {
    await tx.insert(tenant).values({
      id: tenantId,
      slug: `t-${tenantId.slice(0, 8)}`,
      name: 'Last admin',
      settings: {},
      createdAt: new Date(),
    });
    await tx
      .insert(membership)
      .values(users.map((userId, i) => ({ tenantId, userId, role: roles[i] as Role })));
  });
  return { tenantId, users };
}

const roles = (tenantId: string) =>
  withTenant(owner.db, tenantId, async (tx) =>
    (await tx.execute(sql`SELECT role FROM membership ORDER BY role`)).rows.map((r) =>
      String(r.role),
    ),
  );

const upsert = (tenantId: string, userId: string, role: Role) =>
  withTenant(app.db, tenantId, (tx) => members.upsert(tx, tenantId, { userId, role }));

describe('Q-833 WP-606b REQ-SEC-001 a tenant keeps at least one admin', () => {
  it('Q-833 REQ-SEC-001 the last admin demoting themselves is refused and nothing changes', async () => {
    const { tenantId, users } = await tenantWith('admin', 'viewer');
    for (const role of ['developer', 'operator', 'viewer'] as const) {
      await expect(upsert(tenantId, users[0] as string, role)).rejects.toMatchObject({
        name: 'SpurError',
        code: 'CONFIG_INVALID',
        message: 'A tenant must keep at least one admin',
      });
    }
    expect(await roles(tenantId)).toEqual(['admin', 'viewer']);
  });

  it('Q-833 REQ-SEC-001 with two admins one may be demoted, then the other is the last', async () => {
    const { tenantId, users } = await tenantWith('admin', 'admin');
    await upsert(tenantId, users[0] as string, 'viewer');
    expect(await roles(tenantId)).toEqual(['admin', 'viewer']);
    await expect(upsert(tenantId, users[1] as string, 'operator')).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
    // Keeping the admin role, promoting and changing others stay allowed.
    await upsert(tenantId, users[1] as string, 'admin');
    await upsert(tenantId, users[0] as string, 'developer');
    expect(await roles(tenantId)).toEqual(['admin', 'developer']);
  });

  it('Q-833 REQ-SEC-001 two concurrent demotions of the only two admins leave exactly one admin', async () => {
    const { tenantId, users } = await tenantWith('admin', 'admin');
    let firstDone!: () => void;
    const holdFirst = new Promise<void>((resolve) => {
      firstDone = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The first demotion runs and keeps its transaction open until the second has either
    // finished (no lock: it saw two admins too) or is waiting on the first one's row lock.
    const first = withTenant(app.db, tenantId, async (tx) => {
      await members.upsert(tx, tenantId, { userId: users[0] as string, role: 'viewer' });
      firstDone();
      await released;
    });
    await holdFirst;
    const second = upsert(tenantId, users[1] as string, 'viewer').then(
      () => 'demoted',
      (e: unknown) => (e as { code?: string }).code ?? 'error',
    );
    let settled = false;
    void second.finally(() => {
      settled = true;
    });
    const waiting = async () => {
      while (!settled) {
        const { rows } = await owner.db.execute(
          sql`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND pid IN
              (SELECT pid FROM pg_stat_activity WHERE datname = current_database())`,
        );
        if (Number(rows[0]?.n) > 0) return 'waiting';
        await new Promise((r) => setTimeout(r, 20));
      }
      return 'settled';
    };
    await Promise.race([second, waiting()]);
    release();
    await first;
    expect(await second).toBe('CONFIG_INVALID');
    expect(await roles(tenantId)).toEqual(['admin', 'viewer']);
  });
});
