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
import { createInvitationsRepository } from '../src/repositories/invitations.ts';
import { createMembersRepository } from '../src/repositories/members.ts';
import { createPartnersRepository } from '../src/repositories/partners.ts';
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
      // A role change leaves the scope as it was (WP-807).
      scope: { partnerIds: [partners[0]] },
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

describe('CR-090 WP-807 scope writes and reads', () => {
  const inApp = <T>(tenantId: string, fn: Parameters<typeof withTenant<T>>[2]) =>
    withTenant(app.db, tenantId, fn);

  it('REQ-SEC-015 WP-807 AC1 setScope stores the scope normalised, returns the before row, and clears it', async () => {
    const { tenantId, partners, group } = await tenantWithPartners();
    const userId = await addMember(tenantId, 'operator', null);
    const scope = {
      partnerIds: [partners[0].toUpperCase(), partners[0]],
      partnerGroupIds: [group],
    };
    const before = await inApp(tenantId, (tx) => members.setScope(tx, tenantId, userId, scope));
    expect(before).toEqual({ userId, role: 'operator', scope: null });
    const stored = { partnerIds: [partners[0]], partnerGroupIds: [group] };
    expect(await inApp(tenantId, (tx) => members.get(tx, userId))).toEqual({
      userId,
      role: 'operator',
      scope: stored,
    });
    expect((await identity.partnerScopeOf(tenantId, userId))?.sort()).toEqual(
      [partners[0], partners[1]].sort(),
    );
    const listed = await inApp(tenantId, (tx) => members.list(tx, 50, null));
    expect(listed.items.find((m) => m.userId === userId)?.scope).toEqual(stored);
    await inApp(tenantId, (tx) => members.setScope(tx, tenantId, userId, null));
    expect(await identity.partnerScopeOf(tenantId, userId)).toBeNull();
  });

  it('REQ-SEC-015 WP-807 AC1 setScope refuses an Admin or Developer and a non-member, changing nothing', async () => {
    const { tenantId, admin, partners } = await tenantWithPartners();
    const developer = await addMember(tenantId, 'developer', null);
    for (const userId of [admin, developer]) {
      await expect(
        inApp(tenantId, (tx) =>
          members.setScope(tx, tenantId, userId, { partnerIds: [partners[0]] }),
        ),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
      expect((await inApp(tenantId, (tx) => members.get(tx, userId)))?.scope).toBeNull();
    }
    expect(
      await inApp(tenantId, (tx) => members.setScope(tx, tenantId, randomUUID(), null)),
    ).toBeNull();
    // REQ-SEC-001: another tenant's member is not found from this tenant.
    const other = await tenantWithPartners();
    const theirs = await addMember(other.tenantId, 'viewer', null);
    expect(await inApp(tenantId, (tx) => members.setScope(tx, tenantId, theirs, null))).toBeNull();
  });

  it('REQ-SEC-015 REQ-SEC-001 WP-807 AC1 checkScope reports unknown and other-tenant ids and counts reached partners', async () => {
    const { tenantId, partners, group } = await tenantWithPartners();
    const other = await tenantWithPartners();
    const check = await inApp(tenantId, (tx) =>
      members.checkScope(tx, {
        partnerIds: [partners[0], other.partners[0], 'not-a-uuid'],
        partnerGroupIds: [group, other.group],
      }),
    );
    expect(check).toEqual({
      unknownPartnerIds: [other.partners[0], 'not-a-uuid'],
      unknownGroupIds: [other.group],
      partners: 2,
    });
  });

  it('REQ-SEC-015 WP-807 AC4 an accepted invitation copies its scope to a new membership', async () => {
    const { tenantId, admin, partners } = await tenantWithPartners();
    const invitations = createInvitationsRepository(app.db);
    const userId = randomUUID();
    await owner.db.insert(appUser).values({ id: userId, oidcSubject: userId, email: '', name: '' });
    const now = new Date();
    const tokenHash = randomUUID();
    const row = await inApp(tenantId, (tx) =>
      invitations.insert(tx, {
        id: randomUUID(),
        tenantId,
        email: 'scoped@example.test',
        role: 'viewer',
        scope: { partnerIds: [partners[2].toUpperCase()] },
        tokenHash,
        invitedBy: admin,
        createdAt: now,
        expiresAt: new Date(now.getTime() + 60_000),
      }),
    );
    const scope = { partnerIds: [partners[2]], partnerGroupIds: [] };
    expect(row.scope).toEqual(scope);
    const accepted = await inApp(tenantId, (tx) =>
      invitations.accept(tx, row.id, tokenHash, userId, now),
    );
    expect(accepted).toMatchObject({ role: 'viewer', scope });
    expect(await identity.partnerScopeOf(tenantId, userId)).toEqual([partners[2]]);
    // `me` reads the scope through the definer function of migration 0008.
    expect(await identity.membershipsOfUser(userId)).toEqual([
      expect.objectContaining({ tenantId, role: 'viewer', scope }),
    ]);
  });

  it('REQ-SEC-015 WP-807 AC2 the partners list filters to the scope in the query, and pages over it', async () => {
    const { tenantId, partners } = await tenantWithPartners();
    const repo = createPartnersRepository();
    const list = (filter: { partnerIds?: string[]; search?: string }, offset = 0, limit = 50) =>
      inApp(tenantId, async (tx) =>
        (await repo.list(tx, filter, { offset, limit })).map((p) => p.id),
      );
    expect(await list({ partnerIds: [partners[2], partners[0], 'bad'] })).toEqual([
      partners[0],
      partners[2],
    ]);
    expect(await list({ partnerIds: [partners[2], partners[0]] }, 1, 1)).toEqual([partners[2]]);
    expect(await list({ partnerIds: [] })).toEqual([]);
    expect(await list({ partnerIds: [partners[0], partners[1]], search: 'Partner 1' })).toEqual([
      partners[1],
    ]);
    expect(await list({})).toHaveLength(3);
  });
});
