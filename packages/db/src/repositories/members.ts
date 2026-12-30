import {
  idSchema,
  type MembershipScope,
  membershipScopeSchema,
  type Role,
  roleSchema,
  SpurError,
} from '@spur/domain';
import { and, asc, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  membership,
  partner,
  partnerGroup,
  partnerGroupMember,
  SCOPED_ROLES,
} from '../../schema/index.ts';
import type { Database } from '../client.ts';
import { MAX_SCOPE_PARTNERS } from '../identity.ts';
import type { TenantTx } from '../tenant.ts';

// Members repository (WP-505, REQ-API-002, REQ-SEC-001, Q-072). Every read and write runs in a
// `withTenant` transaction, so row-level security limits it to the caller's tenant.

export interface MemberRow {
  userId: string;
  role: Role;
  /** CR-090: the stored scope; null is the whole tenant. Absent on a write: left unchanged. */
  scope?: MembershipScope | null;
}

/** What a scope names, checked against the transaction's tenant before it is stored (CR-090). */
export interface ScopeCheck {
  /** Ids of the scope that name no partner, or no partner group, of the tenant. */
  unknownPartnerIds: string[];
  unknownGroupIds: string[];
  /** Partners the scope resolves to with groups expanded, counted up to MAX_SCOPE_PARTNERS + 1. */
  partners: number;
}

export interface MembersPage {
  items: MemberRow[];
  hasNextPage: boolean;
}

export interface MembersRepository {
  /** Members ordered by user id, `first` of them after `afterUserId` (keyset paging). */
  list(tx: TenantTx, first: number, afterUserId: string | null): Promise<MembersPage>;
  /** The membership of one user in the transaction's tenant, or null. */
  get(tx: TenantTx, userId: string): Promise<MemberRow | null>;
  /**
   * Adds the membership or changes its role. Refuses with CONFIG_INVALID, writing nothing, a
   * change that would leave the tenant without an admin (Q-833 follow-up), and the Admin or
   * Developer role for a member whose membership has a partner scope (CR-090).
   */
  upsert(tx: TenantTx, tenantId: string, row: MemberRow): Promise<void>;
  /**
   * Sets the scope of an existing membership (CR-090, WP-807) and returns the membership as it
   * was, or null when the user is not a member. Refuses with CONFIG_INVALID, writing nothing, a
   * scope for an Admin or Developer membership. The row is locked, so a concurrent role change
   * runs before or after it.
   */
  setScope(
    tx: TenantTx,
    tenantId: string,
    userId: string,
    scope: MembershipScope | null,
  ): Promise<MemberRow | null>;
  /** Checks the ids of a scope against the transaction's tenant (CR-090 open point 3). */
  checkScope(tx: TenantTx, scope: MembershipScope): Promise<ScopeCheck>;
  /**
   * Deletes the membership of `userId` and returns it as it was, or null when the user is not a
   * member of the transaction's tenant (WP-803, REQ-API-013). Refuses with CONFIG_INVALID,
   * deleting nothing, the removal of the tenant's last admin (#359), under the same admin row
   * lock as `upsert`.
   */
  remove(tx: TenantTx, tenantId: string, userId: string): Promise<MemberRow | null>;
  /**
   * The membership of `userId` in `tenantId`, read `FOR SHARE` so that it cannot be removed or
   * changed until the transaction ends, or null when there is none or an id is malformed
   * (WP-841b). Names the tenant as well as running under RLS. A removal that locked the row
   * first makes this wait until it commits, and then the row is gone.
   */
  lockMember(tx: TenantTx, tenantId: string, userId: string): Promise<MemberRow | null>;
  /**
   * Ids of the app_user rows with this email, across tenants (Q-072). Goes through the
   * security-definer function of migration 0003; returns ids only.
   */
  userIdsByEmail(email: string): Promise<string[]>;
  /**
   * Sets the email and name of the app_user row with this OIDC subject, if there is one
   * (CR-039, REQ-SEC-013). `email` is the verified email or ''. Goes through the
   * security-definer function of migration 0005; app_user stays read-only otherwise (Q-004).
   */
  refreshProfile(oidcSubject: string, email: string, name: string): Promise<void>;
}

/** The message of the refusal to remove a tenant's last admin (Q-833 follow-up). */
export const LAST_ADMIN_MESSAGE = 'A tenant must keep at least one admin';

/** CR-090: only Operators and Viewers can be scoped, so a scoped member cannot be promoted. */
export const SCOPED_ROLE_MESSAGE =
  'A member with a partner scope can only be an operator or viewer; clear the scope first';

/** The message of the refusal to scope an Admin or Developer membership (CR-090). */
export const SCOPE_ROLE_MESSAGE = 'Only an operator or viewer membership can have a partner scope';

// Parsed strictly: a stored scope that cannot be read fails the read, never widens it.
const memberRow = z
  .object({ userId: z.string(), role: roleSchema, scope: membershipScopeSchema.nullable() })
  .transform((r): MemberRow => ({ userId: r.userId, role: r.role, scope: r.scope }));
const memberColumns = {
  userId: membership.userId,
  role: membership.role,
  scope: membership.scope,
};

/** The scope as stored: ids lower-cased, each once, in order (CR-090). */
export function normalizeScope(scope: MembershipScope): Required<MembershipScope> {
  const ids = (list: readonly string[] | undefined) => [
    ...new Set((list ?? []).map((id) => id.toLowerCase())),
  ];
  return { partnerIds: ids(scope.partnerIds), partnerGroupIds: ids(scope.partnerGroupIds) };
}

/** The column value of a scope: normalised, or null for the whole tenant. */
const storedScope = (scope: MembershipScope | null) =>
  scope === null ? null : normalizeScope(scope);

/**
 * Locks the tenant's admin memberships to the end of the transaction and returns their user
 * ids (Q-833 follow-up, #359). Every change that can take an admin away (`upsert` to another
 * role, `remove`) takes this lock first, so two such changes run one after the other and the
 * second sees the first one's result. Rows are locked in user id order, so they never deadlock.
 */
async function lockAdmins(tx: TenantTx, tenantId: string): Promise<string[]> {
  const admins = await tx
    .select({ userId: membership.userId })
    .from(membership)
    .where(and(eq(membership.tenantId, tenantId), eq(membership.role, 'admin')))
    .orderBy(asc(membership.userId))
    .for('update');
  return admins.map((a) => a.userId);
}

/** Refuses, with CONFIG_INVALID, a change that leaves no admin but `userId` (#359). */
function refuseUnlessAnotherAdmin(admins: readonly string[], userId: string): void {
  if (admins.every((a) => a === userId)) {
    // SPEC-Q-865: CONFIG_INVALID, as no catalogue code names a refused role change.
    throw new SpurError('CONFIG_INVALID', LAST_ADMIN_MESSAGE);
  }
}

export function createMembersRepository(db: Database): MembersRepository {
  return {
    async list(tx, first, afterUserId) {
      const after =
        afterUserId !== null && idSchema.safeParse(afterUserId).success ? afterUserId : null;
      const rows = await tx
        .select(memberColumns)
        .from(membership)
        .where(after === null ? undefined : gt(membership.userId, after))
        .orderBy(asc(membership.userId))
        .limit(first + 1);
      return {
        items: rows.slice(0, first).map((r) => memberRow.parse(r)),
        hasNextPage: rows.length > first,
      };
    },
    async get(tx, userId) {
      if (!idSchema.safeParse(userId).success) return null;
      const [row] = await tx
        .select(memberColumns)
        .from(membership)
        .where(eq(membership.userId, userId));
      return row === undefined ? null : memberRow.parse(row);
    },
    async upsert(tx, tenantId, row) {
      if (row.role !== 'admin') {
        // Q-833 follow-up: a tenant must keep an admin, else `create-tenant` may assign one.
        const admins = await lockAdmins(tx, tenantId);
        if (admins.includes(row.userId)) refuseUnlessAnotherAdmin(admins, row.userId);
      }
      if (!(SCOPED_ROLES as readonly string[]).includes(row.role)) {
        // CR-090: answered as a refusal here rather than as the check constraint's error; the
        // constraint still refuses a scope set concurrently.
        const [scoped] = await tx
          .select({ userId: membership.userId })
          .from(membership)
          .where(
            and(
              eq(membership.tenantId, tenantId),
              eq(membership.userId, row.userId),
              isNotNull(membership.scope),
            ),
          );
        // SPEC-Q-865: CONFIG_INVALID, as no catalogue code names a refused role change.
        if (scoped !== undefined) throw new SpurError('CONFIG_INVALID', SCOPED_ROLE_MESSAGE);
      }
      // A scope given with the row (inviteUser) is stored with it; an absent one is unchanged.
      const scope = row.scope === undefined ? {} : { scope: storedScope(row.scope) };
      await tx
        .insert(membership)
        .values({ tenantId, userId: row.userId, role: row.role, ...scope })
        .onConflictDoUpdate({
          target: [membership.tenantId, membership.userId],
          set: { role: row.role, ...scope },
        });
    },
    async setScope(tx, tenantId, userId, scope) {
      if (!idSchema.safeParse(userId).success) return null;
      const [row] = await tx
        .select(memberColumns)
        .from(membership)
        .where(and(eq(membership.tenantId, tenantId), eq(membership.userId, userId)))
        .for('update');
      if (row === undefined) return null;
      const before = memberRow.parse(row);
      if (scope !== null && !(SCOPED_ROLES as readonly string[]).includes(before.role)) {
        // SPEC-Q-865: CONFIG_INVALID, as no catalogue code names a refused membership change.
        throw new SpurError('CONFIG_INVALID', SCOPE_ROLE_MESSAGE);
      }
      await tx
        .update(membership)
        .set({ scope: storedScope(scope) })
        .where(and(eq(membership.tenantId, tenantId), eq(membership.userId, userId)));
      return before;
    },
    async checkScope(tx, scope) {
      const { partnerIds, partnerGroupIds } = normalizeScope(scope);
      const known = async (ids: string[], table: typeof partner | typeof partnerGroup) => {
        const valid = ids.filter((id) => idSchema.safeParse(id).success);
        if (valid.length === 0) return new Set<string>();
        const rows = await tx.select({ id: table.id }).from(table).where(inArray(table.id, valid));
        return new Set(rows.map((r) => r.id));
      };
      const partners = await known(partnerIds, partner);
      const groups = await known(partnerGroupIds, partnerGroup);
      const members =
        groups.size === 0
          ? []
          : await tx
              .selectDistinct({ id: partnerGroupMember.partnerId })
              .from(partnerGroupMember)
              .where(inArray(partnerGroupMember.groupId, [...groups]))
              .limit(MAX_SCOPE_PARTNERS + 1);
      const all = new Set([...partners, ...members.map((m) => m.id)]);
      return {
        unknownPartnerIds: partnerIds.filter((id) => !partners.has(id)),
        unknownGroupIds: partnerGroupIds.filter((id) => !groups.has(id)),
        partners: Math.min(all.size, MAX_SCOPE_PARTNERS + 1),
      };
    },
    async remove(tx, tenantId, userId) {
      if (!idSchema.safeParse(userId).success) return null;
      // The admin lock first, as `upsert` takes it, then the member's own row: a concurrent
      // promotion or demotion of this member waits, so the role checked is the role deleted.
      const admins = await lockAdmins(tx, tenantId);
      const [row] = await tx
        .select(memberColumns)
        .from(membership)
        .where(and(eq(membership.tenantId, tenantId), eq(membership.userId, userId)))
        .for('update');
      if (row === undefined) return null;
      const before = memberRow.parse(row);
      if (before.role === 'admin') refuseUnlessAnotherAdmin(admins, userId);
      await tx
        .delete(membership)
        .where(and(eq(membership.tenantId, tenantId), eq(membership.userId, userId)));
      return before;
    },
    async lockMember(tx, tenantId, userId) {
      if (!idSchema.safeParse(tenantId).success || !idSchema.safeParse(userId).success) {
        return null;
      }
      const [row] = await tx
        .select(memberColumns)
        .from(membership)
        .where(and(eq(membership.tenantId, tenantId), eq(membership.userId, userId)))
        .for('share');
      return row === undefined ? null : memberRow.parse(row);
    },
    async userIdsByEmail(email) {
      const { rows } = await db.execute(sql`SELECT id FROM spur_app_user_ids_by_email(${email})`);
      return rows.map((r) => z.object({ id: z.string() }).parse(r).id);
    },
    async refreshProfile(oidcSubject, email, name) {
      await db.execute(
        sql`SELECT spur_app_user_refresh_profile(${oidcSubject}, ${email}, ${name})`,
      );
    },
  };
}
