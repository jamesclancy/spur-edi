import { randomUUID } from 'node:crypto';
import type { Role } from '@spur/domain';
import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { appUser, membership, tenant } from '../schema/index.ts';
import { createDbClient, type DbClient } from '../src/client.ts';
import { createMembersRepository, LAST_ADMIN_MESSAGE } from '../src/repositories/members.ts';
import { type TenantTx, withTenant } from '../src/tenant.ts';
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

const remove = (tenantId: string, userId: string) =>
  withTenant(app.db, tenantId, (tx) => members.remove(tx, tenantId, userId));

const userIds = (tenantId: string) =>
  withTenant(owner.db, tenantId, async (tx) =>
    (await tx.execute(sql`SELECT user_id FROM membership ORDER BY user_id`)).rows.map((r) =>
      String(r.user_id),
    ),
  );

/**
 * Runs `hold` in a transaction kept open until `other` has finished or waits on a lock, then
 * commits it; returns the outcome of `other` (its result, or the SpurError code it threw).
 */
async function whileHeld(
  hold: (tx: TenantTx) => Promise<unknown>,
  tenantId: string,
  other: () => Promise<unknown>,
) {
  let held!: () => void;
  const holding = new Promise<void>((resolve) => {
    held = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = withTenant(app.db, tenantId, async (tx) => {
    await hold(tx);
    held();
    await released;
  });
  await holding;
  const second = other().then(
    (value) => value,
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
      if (Number(rows[0]?.n) > 0) return;
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  await Promise.race([second, waiting()]);
  release();
  await first;
  return second;
}

describe('WP-803 REQ-API-013 members.remove', () => {
  it('WP-803 AC1 REQ-API-013 remove deletes the membership and returns the before image', async () => {
    const { tenantId, users } = await tenantWith('admin', 'developer');
    expect(await remove(tenantId, users[1] as string)).toEqual({
      userId: users[1],
      role: 'developer',
      scope: null,
    });
    expect(await userIds(tenantId)).toEqual([users[0]]);
  });

  it('WP-803 AC4 REQ-API-013 removing a user who is not a member returns null and changes nothing', async () => {
    const { tenantId, users } = await tenantWith('admin', 'viewer');
    expect(await remove(tenantId, randomUUID())).toBeNull();
    expect(await remove(tenantId, 'not-a-uuid')).toBeNull();
    expect(await userIds(tenantId)).toEqual([...users].sort());
  });

  it('WP-803 AC4 REQ-SEC-001 remove never reaches a membership of another tenant', async () => {
    const a = await tenantWith('admin', 'viewer');
    const b = await tenantWith('admin');
    // Under row-level security tenant b cannot see, so cannot delete, a's viewer.
    expect(await remove(b.tenantId, a.users[1] as string)).toBeNull();
    // Even with a's tenant id passed, the transaction's tenant scope decides.
    expect(
      await withTenant(app.db, b.tenantId, (tx) =>
        members.remove(tx, a.tenantId, a.users[1] as string),
      ),
    ).toBeNull();
    expect(await userIds(a.tenantId)).toEqual([...a.users].sort());
    expect(await userIds(b.tenantId)).toEqual(b.users);
  });

  it('WP-803 AC2 #359 removing the only admin is refused with the last-admin message and changes nothing', async () => {
    const { tenantId, users } = await tenantWith('admin', 'viewer');
    await expect(remove(tenantId, users[0] as string)).rejects.toMatchObject({
      name: 'SpurError',
      code: 'CONFIG_INVALID',
      message: LAST_ADMIN_MESSAGE,
    });
    expect(await roles(tenantId)).toEqual(['admin', 'viewer']);
  });

  it('WP-803 AC2 #359 with two admins one may be removed, then the other is the last', async () => {
    const { tenantId, users } = await tenantWith('admin', 'admin');
    await remove(tenantId, users[0] as string);
    await expect(remove(tenantId, users[1] as string)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
    expect(await userIds(tenantId)).toEqual([users[1]]);
  });

  it('WP-803 AC2 #359 two concurrent removals of the only two admins leave exactly one admin', async () => {
    const { tenantId, users } = await tenantWith('admin', 'admin', 'viewer');
    const second = await whileHeld(
      (tx) => members.remove(tx, tenantId, users[0] as string),
      tenantId,
      () => remove(tenantId, users[1] as string),
    );
    expect(second).toBe('CONFIG_INVALID');
    expect(await roles(tenantId)).toEqual(['admin', 'viewer']);
  });

  it('WP-803 AC2 #359 a removal and a concurrent demotion of the only two admins leave one admin', async () => {
    const { tenantId, users } = await tenantWith('admin', 'admin');
    const demoted = await whileHeld(
      (tx) => members.remove(tx, tenantId, users[0] as string),
      tenantId,
      () => upsert(tenantId, users[1] as string, 'viewer'),
    );
    expect(demoted).toBe('CONFIG_INVALID');
    expect(await roles(tenantId)).toEqual(['admin']);
    const { tenantId: t2, users: u2 } = await tenantWith('admin', 'admin');
    const removed = await whileHeld(
      (tx) => members.upsert(tx, t2, { userId: u2[0] as string, role: 'operator' }),
      t2,
      () => remove(t2, u2[1] as string),
    );
    expect(removed).toBe('CONFIG_INVALID');
    expect(await roles(t2)).toEqual(['admin', 'operator']);
  });
});
