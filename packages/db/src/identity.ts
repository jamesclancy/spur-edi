import { idSchema, type Role, roleSchema } from '@spur/domain';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from './client.ts';
import { withTenant } from './tenant.ts';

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
  })
  .transform((r) => ({
    tenantId: r.tenant_id,
    tenantSlug: r.tenant_slug,
    tenantName: r.tenant_name,
    role: r.role,
  }));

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
