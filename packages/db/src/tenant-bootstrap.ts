import { createHash } from 'node:crypto';
import { type ClockLike, newId, SPUR_ID_NAMESPACE, SpurError } from '@spur/domain';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { auditEvent, membership, tenant } from '../schema/index.ts';
import { generateApiKeyFor, hashApiKey } from './api-key.ts';
import type { Database } from './client.ts';
import { createApiKeysRepository } from './repositories/api-keys.ts';
import { withTenant } from './tenant.ts';

// Tenant and first-admin bootstrap (WP-606b, Q-698). The `migrate` function runs it as the owner
// role, which row-level security still binds (every tenant table FORCEs it), so each statement
// runs inside `withTenant` for the tenant the slug names.

/** The actor of audit events no person caused (also used by bundle applies in apps/api). */
export const SYSTEM_ACTOR_ID = '00000000-0000-0000-0000-000000000000';

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Q-830: section 7 gives `slug text unique` and no format, so the conservative reading is a
 * DNS label: 2 to 63 lower-case letters, digits and hyphens, starting with a letter and not ending
 * with a hyphen. A UUID-shaped slug is refused: `x-spur-tenant` takes a slug or an id (Q-070).
 */
export const tenantSlugSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/,
    'Must be 2 to 63 of a-z, 0-9 and -, starting with a letter',
  )
  .refine((s) => !UUID_SHAPE.test(s), 'Must not look like a tenant id');

/** The input of `createTenantWithAdmin` and of the migrate function's `create-tenant` (Q-698). */
export const createTenantInputSchema = z
  .object({
    slug: tenantSlugSchema,
    name: z.string().trim().min(1, 'Must not be empty').max(200),
    adminEmail: z.email().max(254),
    // The API's createApiKey limits (packages/graphql).
    apiKeyName: z.string().trim().min(1, 'Must not be empty').max(200).optional(),
  })
  .strict();
export type CreateTenantInput = z.infer<typeof createTenantInputSchema>;

export interface CreateTenantResult {
  tenantId: string;
  slug: string;
  /** False when the slug's tenant existed already; it is then returned unchanged. */
  created: boolean;
  /** True only on the call that made the user with the verified email the first admin (Q-833). */
  adminAssigned: boolean;
  /** The new admin API key, present only on the call that made it (REQ-SEC-005). */
  apiKey?: string;
}

/**
 * Parses the input (REQ-CON-003). Throws CONFIG_INVALID naming the bad fields and never their
 * values: the email is personal data and must not reach a log through an error.
 */
export function parseCreateTenantInput(input: unknown): CreateTenantInput {
  const parsed = createTenantInputSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((i) =>
    i.code === 'unrecognized_keys'
      ? { fields: i.keys, problem: `${i.keys.join(', ')}: Not allowed` }
      : { fields: [i.path.join('.')], problem: `${i.path.join('.')}: ${i.message}` },
  );
  const fields = [...new Set(issues.flatMap((i) => i.fields))].sort();
  const problems = issues.map((i) => i.problem);
  throw new SpurError('CONFIG_INVALID', `Invalid create-tenant request: ${problems.join('; ')}`, {
    details: { fields },
  });
}

/** An email for a log line: the first character and the domain (`o***@example.com`). */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

/** RFC 9562 UUIDv5 (SHA-1, name-based) of `name` in `namespace`. */
function uuidV5(name: string, namespace: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from(namespace.replaceAll('-', ''), 'hex'))
    .update(name, 'utf8')
    .digest();
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Q-831: the id of the tenant this command makes for a slug, a UUIDv5 of the slug. The
 * owner cannot find a tenant by slug through row-level security, so the id is derived: a repeat
 * finds the same row, and concurrent calls insert the same key, which makes it idempotent.
 */
export function tenantIdForSlug(slug: string): string {
  return uuidV5(`tenant:${slug}`, SPUR_ID_NAMESPACE);
}

export interface CreateTenantOptions {
  clock: ClockLike;
}

/**
 * Creates the tenant if its slug is new, otherwise returns it unchanged. While the tenant has no
 * admin (Q-833), makes the one user with the verified email (REQ-SEC-013, compared without regard
 * to case; Q-832) its admin, unless they are a member already; on that call only, with
 * `apiKeyName`, creates an `["admin"]` key created by them and returns its value once
 * (REQ-SEC-005). A tenant that has an admin gets nothing: no admin, no key, no write. Each change
 * is audited by the system actor (REQ-SEC-008). Run it as the owner role (Q-698).
 *
 * One transaction holds the tenant row's lock, so concurrent calls for a slug make one tenant,
 * one admin and at most one key. A slug held by a tenant this command did not make (its id is
 * not the slug's UUIDv5) is refused with CONFLICT.
 */
export async function createTenantWithAdmin(
  db: Database,
  input: CreateTenantInput,
  options: CreateTenantOptions,
): Promise<CreateTenantResult> {
  const { slug, name, adminEmail, apiKeyName } = parseCreateTenantInput(input);
  const tenantId = tenantIdForSlug(slug);
  const { clock } = options;

  return withTenant(db, tenantId, async (tx) => {
    const audit = async (
      action: string,
      entityType: string,
      entityId: string,
      after: Record<string, unknown>,
    ) => {
      await tx.insert(auditEvent).values({
        id: newId(clock),
        tenantId,
        actorId: SYSTEM_ACTOR_ID,
        action,
        entityType,
        entityId,
        before: null,
        after,
        at: clock.now(),
      });
    };

    // ON CONFLICT covers the id and the slug: a concurrent call waits here for the first.
    const inserted = await tx
      .insert(tenant)
      .values({ id: tenantId, slug, name, settings: {}, createdAt: clock.now() })
      .onConflictDoNothing()
      .returning({ id: tenant.id });
    const [row] = await tx
      .select({ id: tenant.id })
      .from(tenant)
      .where(eq(tenant.id, tenantId))
      .for('update');
    if (row === undefined) {
      throw new SpurError('CONFLICT', 'The slug belongs to a tenant this command did not create', {
        details: { fields: ['slug'] },
      });
    }
    const created = inserted.length > 0;
    if (created) await audit('createTenant', 'tenant', tenantId, { slug, name });

    const result: CreateTenantResult = { tenantId, slug, created, adminAssigned: false };
    // Q-833: only the first admin is made here. Once the tenant has one, a call assigns nobody,
    // mints no key and writes nothing, so an invoker of migrate cannot obtain an admin key for a
    // tenant that is already in use.
    const [anyAdmin] = await tx
      .select({ userId: membership.userId })
      .from(membership)
      .where(and(eq(membership.tenantId, tenantId), eq(membership.role, 'admin')))
      .limit(1);
    if (anyAdmin !== undefined) return result;

    // Q-832: only one verified match counts; two users sharing an email assign nobody.
    const { rows: users } = await tx.execute(
      sql`SELECT id FROM spur_app_user_ids_by_email(${adminEmail})`,
    );
    if (users.length !== 1) return result;
    const userId = z.object({ id: z.string() }).parse(users[0]).id;
    const [member] = await tx
      .select({ role: membership.role })
      .from(membership)
      .where(and(eq(membership.tenantId, tenantId), eq(membership.userId, userId)));
    // Q-832: an existing member keeps the role they have; the command never changes a role.
    if (member !== undefined) return result;
    await tx.insert(membership).values({ tenantId, userId, role: 'admin' });
    await audit('createTenantAdmin', 'membership', userId, { userId, role: 'admin' });

    // Q-833: a key only on the call that assigned this admin.
    const assigned: CreateTenantResult = { ...result, adminAssigned: true };
    if (apiKeyName === undefined) return assigned;
    const apiKeys = createApiKeysRepository();
    if ((await apiKeys.list(tx)).some((k) => k.name === apiKeyName)) return assigned;
    const keyId = newId(clock);
    const secret = generateApiKeyFor(keyId);
    await apiKeys.insert(tx, {
      id: keyId,
      tenantId,
      name: apiKeyName,
      keyHash: hashApiKey(secret),
      scopes: ['admin'],
      createdBy: userId,
    });
    // The image the API writes for createApiKey: never the key or its hash.
    await audit('createApiKey', 'api_key', keyId, {
      name: apiKeyName,
      scopes: ['admin'],
      revokedAt: null,
    });
    return { ...assigned, apiKey: secret };
  });
}
