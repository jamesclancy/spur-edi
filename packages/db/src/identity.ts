import {
  idSchema,
  type MembershipScope,
  membershipScopeSchema,
  type Role,
  roleSchema,
} from '@spur/domain';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from './client.ts';
import { parseTenantId, withTenant } from './tenant.ts';

// Identity repository for the API server (WP-501, Q-070, Q-071). Lookups that happen before
// the tenant is known go through the security-definer functions of migration 0002; the rest
// run inside `withTenant`, so row-level security still applies.

export interface AppUserRow {
  id: string;
  oidcSubject: string;
  email: string;
  name: string;
}

export interface UserMembershipRow {
  tenantId: string;
  tenantSlug: string;
  tenantName: string;
  role: Role;
  /** CR-090: the membership's stored scope, ids as written; null is the whole tenant. */
  scope: MembershipScope | null;
}

export interface ApiKeyAuthRow {
  id: string;
  tenantId: string;
  keyHash: string;
  scopes: string[];
  createdBy: string;
  revokedAt: Date | null;
}

export interface IdentityRepository {
  /** Creates the app_user row on first sign-in; returns the existing row otherwise. */
  ensureUser(user: AppUserRow): Promise<AppUserRow>;
  /** Every membership of the user across tenants. */
  membershipsOfUser(userId: string): Promise<UserMembershipRow[]>;
  apiKeyById(id: string): Promise<ApiKeyAuthRow | null>;
  /** The user's role in the tenant, or null without a membership. */
  roleOf(tenantId: string, userId: string): Promise<Role | null>;
  /**
   * REQ-SEC-015, CR-090: the partner ids the user's membership in the tenant is scoped to, with
   * partner groups expanded as they are now, or null for an unscoped membership (or none). Only
   * ids of the tenant's existing partners count, so the list may be empty; it is cut after
   * MAX_SCOPE_PARTNERS + 1 ids, enough for the caller to refuse a scope that is too large.
   */
  partnerScopeOf(tenantId: string, userId: string): Promise<string[] | null>;
  /** Sets `last_used_at` unless it was set less than a minute before `at` (REQ-SEC-005). */
  touchApiKey(tenantId: string, id: string, at: Date): Promise<void>;
  /** Users visible in the tenant (members only), in no particular order. */
  usersByIds(tenantId: string, ids: readonly string[]): Promise<AppUserRow[]>;
  /** Resolves when the database answers (`/readyz`). */
  ping(): Promise<void>;
}

const userRow = z
  .object({ id: z.string(), oidc_subject: z.string(), email: z.string(), name: z.string() })
  .transform(({ oidc_subject, ...rest }) => ({ ...rest, oidcSubject: oidc_subject }));

const membershipRow = z
  .object({
    tenant_id: z.string(),
    tenant_slug: z.string(),
    tenant_name: z.string(),
    role: roleSchema,
    // Parsed strictly: a stored scope that cannot be read fails the read, never widens it.
    scope: membershipScopeSchema.nullable(),
  })
  .transform((r) => ({
    tenantId: r.tenant_id,
    tenantSlug: r.tenant_slug,
    tenantName: r.tenant_name,
    role: r.role,
    scope: r.scope,
  }));

const scopeRow = z.object({ scoped: z.boolean(), partner_ids: z.array(z.string()) });

const apiKeyRow = z
  .object({
    id: z.string(),
    tenant_id: z.string(),
    key_hash: z.string(),
    scopes: z.array(z.string()),
    created_by: z.string(),
    // node-postgres through Drizzle's execute may return timestamptz as text.
    revoked_at: z.union([z.date(), z.string().transform((t) => new Date(t))]).nullable(),
  })
  .transform((r) => ({
    id: r.id,
    tenantId: r.tenant_id,
    keyHash: r.key_hash,
    scopes: r.scopes,
    createdBy: r.created_by,
    revokedAt: r.revoked_at,
  }));

/** CR-090 open point 3: the most partners a scope may resolve to after expanding groups. */
export const MAX_SCOPE_PARTNERS = 500;

/** The ids in `scope -> key` as lower-case text; anything but an array of strings reads as none. */
const scopeIds = (key: 'partnerIds' | 'partnerGroupIds') => sql`
  SELECT lower(e) FROM jsonb_array_elements_text(
    CASE WHEN jsonb_typeof(m.scope -> ${key}) = 'array' THEN m.scope -> ${key}
         ELSE '[]'::jsonb END) e`;

/** The identity repository over a Drizzle client connected as spur_app. */
export function createIdentityRepository(db: Database): IdentityRepository {
  const rows = async (query: ReturnType<typeof sql>) => (await db.execute(query)).rows;
  return {
    async ensureUser(u) {
      const [row] = await rows(
        sql`SELECT * FROM spur_app_user_ensure(${u.id}::uuid, ${u.oidcSubject}, ${u.email}, ${u.name})`,
      );
      return userRow.parse(row);
    },
    async membershipsOfUser(userId) {
      const result = await rows(sql`SELECT * FROM spur_memberships_of_user(${userId}::uuid)`);
      return result.map((r) => membershipRow.parse(r));
    },
    async apiKeyById(id) {
      const [row] = await rows(sql`SELECT * FROM spur_api_key_by_id(${id}::uuid)`);
      return row === undefined ? null : apiKeyRow.parse(row);
    },
    roleOf: (tenantId, userId) =>
      withTenant(db, tenantId, async (tx) => {
        const { rows: found } = await tx.execute(
          sql`SELECT role FROM membership WHERE user_id = ${userId}::uuid`,
        );
        const role = roleSchema.safeParse(found[0]?.role);
        return role.success ? role.data : null;
      }),
    partnerScopeOf: (tenantId, userId) =>
      withTenant(db, tenantId, async (tx) => {
        if (!idSchema.safeParse(userId).success) return null;
        // Row-level security limits every table to the tenant; the tenant is named as well.
        const { rows: found } = await tx.execute(sql`
          SELECT m.scope IS NOT NULL AS scoped,
            ARRAY(
              SELECT p.id::text FROM partner p
              WHERE p.tenant_id = m.tenant_id
                AND (p.id::text IN (${scopeIds('partnerIds')})
                  OR p.id IN (SELECT g.partner_id FROM partner_group_member g
                              WHERE g.tenant_id = m.tenant_id
                                AND g.group_id::text IN (${scopeIds('partnerGroupIds')})))
              ORDER BY p.id
              LIMIT ${MAX_SCOPE_PARTNERS + 1}
            ) AS partner_ids
          FROM membership m
          WHERE m.tenant_id = ${parseTenantId(tenantId)}::uuid AND m.user_id = ${userId}::uuid`);
        if (found[0] === undefined) return null;
        // Parsed strictly: a row that cannot be read fails the request, never widens it.
        const row = scopeRow.parse(found[0]);
        return row.scoped ? row.partner_ids : null;
      }),
    touchApiKey: (tenantId, id, at) =>
      withTenant(db, tenantId, async (tx) => {
        await tx.execute(sql`
          UPDATE api_key SET last_used_at = ${at.toISOString()}::timestamptz
          WHERE id = ${id}::uuid
            AND (last_used_at IS NULL
                 OR last_used_at <= ${at.toISOString()}::timestamptz - interval '1 minute')`);
      }),
    usersByIds: (tenantId, all) => {
      const ids = all.filter((id) => idSchema.safeParse(id).success);
      return ids.length === 0
        ? Promise.resolve([])
        : withTenant(db, tenantId, async (tx) => {
            const { rows: found } = await tx.execute(
              sql`SELECT id, oidc_subject, email, name FROM app_user
                  WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[])`,
            );
            return found.map((r) => userRow.parse(r));
          });
    },
    async ping() {
      await db.execute(sql`SELECT 1`);
    },
  };
}
