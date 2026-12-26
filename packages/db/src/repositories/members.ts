import { idSchema, type Role, roleSchema, SpurError } from '@spur/domain';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { membership } from '../../schema/index.ts';
import type { Database } from '../client.ts';
import type { TenantTx } from '../tenant.ts';

// Members repository (WP-505, REQ-API-002, REQ-SEC-001, Q-072). Every read and write runs in a
// `withTenant` transaction, so row-level security limits it to the caller's tenant.

export interface MemberRow {
  userId: string;
  role: Role;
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
   * change that would leave the tenant without an admin (Q-833 follow-up).
   */
  upsert(tx: TenantTx, tenantId: string, row: MemberRow): Promise<void>;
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

const memberRow = z
  .object({ userId: z.string(), role: roleSchema })
  .transform((r): MemberRow => ({ userId: r.userId, role: r.role }));

export function createMembersRepository(db: Database): MembersRepository {
  return {
    async list(tx, first, afterUserId) {
      const after =
        afterUserId !== null && idSchema.safeParse(afterUserId).success ? afterUserId : null;
      const rows = await tx
        .select({ userId: membership.userId, role: membership.role })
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
        .select({ userId: membership.userId, role: membership.role })
        .from(membership)
        .where(eq(membership.userId, userId));
      return row === undefined ? null : memberRow.parse(row);
    },
    async upsert(tx, tenantId, row) {
      if (row.role !== 'admin') {
        // Q-833 follow-up: a tenant must keep an admin, else `create-tenant` may assign one.
        // The admin rows stay locked to the end of the transaction, so two concurrent
        // demotions run one after the other and the second sees the first one's result.
        const admins = await tx
          .select({ userId: membership.userId })
          .from(membership)
          .where(and(eq(membership.tenantId, tenantId), eq(membership.role, 'admin')))
          .orderBy(asc(membership.userId))
          .for('update');
        if (admins.some((a) => a.userId === row.userId) && admins.length <= 1) {
          // SPEC-Q-865: CONFIG_INVALID, as no catalogue code names a refused role change.
          throw new SpurError('CONFIG_INVALID', LAST_ADMIN_MESSAGE);
        }
      }
      await tx
        .insert(membership)
        .values({ tenantId, userId: row.userId, role: row.role })
        .onConflictDoUpdate({
          target: [membership.tenantId, membership.userId],
          set: { role: row.role },
        });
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
