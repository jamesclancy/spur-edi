import { randomUUID } from 'node:crypto';
import type { Role } from '@spur/domain';
import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import {
  appUser,
  membership,
  partner,
  partnerGroup,
  partnerGroupMember,
  tenant,
} from '../schema/index.ts';
import { createDbClient, type DbClient } from '../src/client.ts';
import { createIdentityRepository, MAX_SCOPE_PARTNERS } from '../src/identity.ts';
import { createMembersRepository } from '../src/repositories/members.ts';
import { withTenant } from '../src/tenant.ts';
import { migratedDatabase, sqlState } from './helpers.ts';

// CR-090, REQ-SEC-015 (WP-806): the membership scope column, its role check and the scope the
// API resolves at authentication. Runs as spur_app under row-level security, on a migrated
// Testcontainers PostgreSQL.

const db = await migratedDatabase();
const owner: DbClient = createDbClient(db.owner);
const app: DbClient = createDbClient({ ...db.app, max: 4 });
const identity = createIdentityRepository(app.db);
const members = createMembersRepository(app.db);

afterAll(async () => {
  await app.close();
  await owner.close();
});

const CHECK_VIOLATION = '23514';

interface Scope {
  partnerIds?: string[];
  partnerGroupIds?: string[];
}

/** A tenant with three partners, a group holding the second, and one admin. */
async function tenantWithPartners() {
  const tenantId = randomUUID();
  const admin = randomUUID();
  const partners = [randomUUID(), randomUUID(), randomUUID()] as const;
  const group = randomUUID();
  await owner.db.insert(appUser).values({ id: admin, oidcSubject: admin, email: '', name: '' });
  await withTenant(owner.db, tenantId, async (tx) => {
    await tx.insert(tenant).values({
      id: tenantId,
      slug: `s-${tenantId.slice(0, 8)}`,
      name: 'Scopes',
      settings: {},
      createdAt: new Date(),
    });
    await tx.insert(membership).values({ tenantId, userId: admin, role: 'admin' });
    await tx.insert(partner).values(
      partners.map((id, i) => ({
        id,
        tenantId,
        code: `P${i}`,
        name: `Partner ${i}`,
        isSelf: false,
        active: true,
        attributes: {},
      })),
    );
    await tx.insert(partnerGroup).values({ id: group, tenantId, code: 'G', name: 'Group' });
    await tx
      .insert(partnerGroupMember)
      .values({ tenantId, groupId: group, partnerId: partners[1] });
  });
  return { tenantId, admin, partners, group };
}

/** Adds a member with this role and scope through the owner (as WP-807's writes will). */
async function addMember(tenantId: string, role: Role, scope: Scope | null): Promise<string> {
  const userId = randomUUID();
  await owner.db.insert(appUser).values({ id: userId, oidcSubject: userId, email: '', name: '' });
  await withTenant(owner.db, tenantId, (tx) =>
    tx.insert(membership).values({ tenantId, userId, role, scope }),
  );
  return userId;
}

/** The SQLSTATE of writing a membership row with `role` and `scope` as spur_app. */
function writeAsApp(tenantId: string, role: Role, scope: Scope | null): Promise<string> {
  return sqlState(
    withTenant(app.db, tenantId, async (tx) => {
      const userId = randomUUID();
      await owner.db
        .insert(appUser)
        .values({ id: userId, oidcSubject: userId, email: '', name: '' });
      await tx.execute(sql`
        INSERT INTO membership (tenant_id, user_id, role, scope)
        VALUES (${tenantId}::uuid, ${userId}::uuid, ${role},
                ${scope === null ? null : JSON.stringify(scope)}::jsonb)`);
    }).catch((error: unknown) => {
      throw (error as { cause?: unknown }).cause ?? error;
    }),
  );
}

describe('CR-090 membership.scope column and role check', () => {
  it('WP-806 AC6 CR-090 a scope on an Admin or Developer membership is refused by the check constraint', async () => {
    const { tenantId, partners } = await tenantWithPartners();
    const scope = { partnerIds: [partners[0]] };
    expect(await writeAsApp(tenantId, 'admin', scope)).toBe(CHECK_VIOLATION);
    expect(await writeAsApp(tenantId, 'developer', scope)).toBe(CHECK_VIOLATION);
    expect(await writeAsApp(tenantId, 'operator', scope)).toBe('none');
    expect(await writeAsApp(tenantId, 'viewer', scope)).toBe('none');
    for (const role of ['admin', 'developer', 'operator', 'viewer'] as const) {
      expect(await writeAsApp(tenantId, role, null)).toBe('none');
    }
  });

  it('WP-806 AC6 promoting a scoped member to Admin or Developer is refused and changes nothing', async () => {
    const { tenantId, partners } = await tenantWithPartners();
    const userId = await addMember(tenantId, 'viewer', { partnerIds: [partners[0]] });
    const raw = withTenant(app.db, tenantId, (tx) =>
      tx.execute(sql`UPDATE membership SET role = 'admin' WHERE user_id = ${userId}::uuid`),
    ).catch((error: unknown) => {
      throw (error as { cause?: unknown }).cause ?? error;
    });
    expect(await sqlState(raw)).toBe(CHECK_VIOLATION);
    for (const role of ['admin', 'developer'] as const) {
      await expect(
        withTenant(app.db, tenantId, (tx) => members.upsert(tx, tenantId, { userId, role })),
      ).rejects.toMatchObject({ name: 'SpurError', code: 'CONFIG_INVALID' });
    }
    await withTenant(app.db, tenantId, (tx) =>
      members.upsert(tx, tenantId, { userId, role: 'operator' }),
    );
    expect(await withTenant(app.db, tenantId, (tx) => members.get(tx, userId))).toEqual({
      userId,
      role: 'operator',
    });
  });
});

describe('REQ-SEC-015 partnerScopeOf resolves the scope at authentication', () => {
  it('REQ-SEC-015 WP-806 AC5 an unscoped membership, and a user with none, resolve to null', async () => {
    const { tenantId, admin } = await tenantWithPartners();
    const viewer = await addMember(tenantId, 'viewer', null);
    expect(await identity.partnerScopeOf(tenantId, admin)).toBeNull();
    expect(await identity.partnerScopeOf(tenantId, viewer)).toBeNull();
    expect(await identity.partnerScopeOf(tenantId, randomUUID())).toBeNull();
  });

  it('REQ-SEC-015 WP-806 deliverable 2 partners and expanded groups, without duplicates', async () => {
    const { tenantId, partners, group } = await tenantWithPartners();
    const userId = await addMember(tenantId, 'operator', {
      partnerIds: [partners[0], partners[1]],
      partnerGroupIds: [group],
    });
    const scope = await identity.partnerScopeOf(tenantId, userId);
    expect(scope?.sort()).toEqual([partners[0], partners[1]].sort());
  });

  it('REQ-SEC-015 WP-806 AC8 a partner added to a scoped group is in the next resolution', async () => {
    const { tenantId, partners, group } = await tenantWithPartners();
    const userId = await addMember(tenantId, 'viewer', { partnerGroupIds: [group] });
    expect(await identity.partnerScopeOf(tenantId, userId)).toEqual([partners[1]]);
    await withTenant(owner.db, tenantId, (tx) =>
      tx.insert(partnerGroupMember).values({ tenantId, groupId: group, partnerId: partners[2] }),
    );
    expect((await identity.partnerScopeOf(tenantId, userId))?.sort()).toEqual(
      [partners[1], partners[2]].sort(),
    );
    await withTenant(owner.db, tenantId, (tx) =>
      tx.execute(sql`DELETE FROM partner_group_member WHERE partner_id = ${partners[1]}::uuid`),
    );
    expect(await identity.partnerScopeOf(tenantId, userId)).toEqual([partners[2]]);
  });

  it('REQ-SEC-015 REQ-SEC-001 ids that name no partner of the tenant resolve to nothing, so the scope is empty', async () => {
    const mine = await tenantWithPartners();
    const other = await tenantWithPartners();
    const userId = await addMember(mine.tenantId, 'viewer', {
      partnerIds: [other.partners[0], randomUUID()],
      partnerGroupIds: [other.group, randomUUID()],
    });
    expect(await identity.partnerScopeOf(mine.tenantId, userId)).toEqual([]);
    const empty = await addMember(mine.tenantId, 'viewer', {});
    expect(await identity.partnerScopeOf(mine.tenantId, empty)).toEqual([]);
  });

  it('REQ-SEC-015 CR-090 open point 3 a scope above the partner limit is reported in full, for the caller to refuse', async () => {
    const { tenantId } = await tenantWithPartners();
    const many = Array.from({ length: MAX_SCOPE_PARTNERS + 1 }, () => randomUUID());
    await withTenant(owner.db, tenantId, (tx) =>
      tx.insert(partner).values(
        many.map((id, i) => ({
          id,
          tenantId,
          code: `M${i}`,
          name: `Many ${i}`,
          isSelf: false,
          active: true,
          attributes: {},
        })),
      ),
    );
    const userId = await addMember(tenantId, 'viewer', { partnerIds: many });
    expect(await identity.partnerScopeOf(tenantId, userId)).toHaveLength(MAX_SCOPE_PARTNERS + 1);
  });
});
