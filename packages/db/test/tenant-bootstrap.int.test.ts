import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { appUser, membership, tenant } from '../schema/index.ts';
import { verifyApiKey } from '../src/api-key.ts';
import { createDbClient, type DbClient } from '../src/client.ts';
import { createIdentityRepository } from '../src/identity.ts';
import { withTenant } from '../src/tenant.ts';
import {
  createTenantWithAdmin,
  SYSTEM_ACTOR_ID,
  tenantIdForSlug,
} from '../src/tenant-bootstrap.ts';
import { migratedDatabase } from './helpers.ts';

// WP-606b AC1 to AC4 and AC6 (storage side): the tenant bootstrap as the owner role, on a
// migrated Testcontainers PostgreSQL. AC5 and the key's authentication are proven through the
// API in apps/api/test/tenant-bootstrap.int.test.ts.

const db = await migratedDatabase();
const owner: DbClient = createDbClient(db.owner);
const app: DbClient = createDbClient(db.app);
const clock = { now: () => new Date('2026-12-26T10:00:00.000Z') };

const VERIFIED = randomUUID();
const UNVERIFIED = randomUUID();
await owner.db.insert(appUser).values([
  { id: VERIFIED, oidcSubject: randomUUID(), email: 'Ops.Admin@Example.com', name: 'Ops' },
  // REQ-SEC-013: a user whose provider did not verify the email is stored without one.
  { id: UNVERIFIED, oidcSubject: randomUUID(), email: '', name: 'Nobody' },
]);

afterAll(async () => {
  await app.close();
  await owner.close();
});

const slug = () => `t-${randomUUID().slice(0, 8)}`;

/** Every row of the tenant's tables this command writes, read by the owner under the tenant. */
async function snapshot(tenantId: string) {
  return withTenant(owner.db, tenantId, async (tx) => {
    const read = async (table: string) =>
      (await tx.execute(sql.raw(`SELECT * FROM ${table} ORDER BY 1, 2`))).rows;
    return {
      tenant: await read('tenant'),
      membership: await read('membership'),
      apiKey: await read('api_key'),
      audit: await read('audit_event'),
    };
  });
}

describe('WP-606b tenant bootstrap on PostgreSQL', () => {
  it('Q-698 AC1 creates the tenant; a repeat with the same slug returns the same id, created false, and changes nothing', async () => {
    const s = slug();
    const first = await createTenantWithAdmin(
      owner.db,
      { slug: s, name: 'First Name', adminEmail: 'absent@example.com' },
      { clock },
    );
    expect(first).toEqual({
      tenantId: tenantIdForSlug(s),
      slug: s,
      created: true,
      adminAssigned: false,
    });
    const before = await snapshot(first.tenantId);
    expect(before.tenant).toMatchObject([{ id: first.tenantId, slug: s, name: 'First Name' }]);

    const again = await createTenantWithAdmin(
      owner.db,
      { slug: s, name: 'Another Name', adminEmail: 'absent@example.com' },
      { clock },
    );
    expect(again).toEqual({ ...first, created: false });
    expect(await snapshot(first.tenantId)).toEqual(before);
  });

  it('Q-698 AC1 a slug held by a tenant this command did not create is refused with CONFLICT and nothing changes', async () => {
    const s = slug();
    const otherId = randomUUID();
    await withTenant(owner.db, otherId, (tx) =>
      tx
        .insert(tenant)
        .values({ id: otherId, slug: s, name: 'Seeded', settings: {}, createdAt: clock.now() }),
    );
    await expect(
      createTenantWithAdmin(
        owner.db,
        { slug: s, name: 'X', adminEmail: 'ops.admin@example.com', apiKeyName: 'k' },
        { clock },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await snapshot(tenantIdForSlug(s))).toEqual({
      tenant: [],
      membership: [],
      apiKey: [],
      audit: [],
    });
    expect((await snapshot(otherId)).membership).toEqual([]);
  });

  it('REQ-SEC-013 AC2 a user with the verified email, in any case, becomes admin of the new tenant', async () => {
    const result = await createTenantWithAdmin(
      owner.db,
      { slug: slug(), name: 'Acme Two', adminEmail: 'OPS.admin@example.COM' },
      { clock },
    );
    expect(result).toMatchObject({ created: true, adminAssigned: true });
    const identity = createIdentityRepository(app.db);
    expect(await identity.roleOf(result.tenantId, VERIFIED)).toBe('admin');
    expect(await identity.membershipsOfUser(VERIFIED)).toContainEqual(
      expect.objectContaining({ tenantId: result.tenantId, role: 'admin' }),
    );
  });

  it('REQ-SEC-013 AC2 an absent or unverified email creates the tenant with adminAssigned false and no member', async () => {
    for (const adminEmail of ['nobody@example.com', 'ops.admin@example.org']) {
      const result = await createTenantWithAdmin(
        owner.db,
        { slug: slug(), name: 'Lonely', adminEmail },
        { clock },
      );
      expect(result).toMatchObject({ created: true, adminAssigned: false });
      expect((await snapshot(result.tenantId)).membership).toEqual([]);
    }
  });

  it('REQ-SEC-013 AC2 an existing tenant gets the admin on a later call, once the user has signed in', async () => {
    const s = slug();
    const userId = randomUUID();
    const email = `${s}@example.com`;
    const first = await createTenantWithAdmin(
      owner.db,
      { slug: s, name: 'Later', adminEmail: email },
      { clock },
    );
    expect(first.adminAssigned).toBe(false);
    await owner.db
      .insert(appUser)
      .values({ id: userId, oidcSubject: randomUUID(), email, name: 'L' });
    const second = await createTenantWithAdmin(
      owner.db,
      { slug: s, name: 'Later', adminEmail: email },
      { clock },
    );
    expect(second).toMatchObject({ tenantId: first.tenantId, created: false, adminAssigned: true });
    expect((await snapshot(first.tenantId)).membership).toEqual([
      { tenant_id: first.tenantId, user_id: userId, role: 'admin', scope: null },
    ]);
  });

  it('REQ-SEC-008 AC3 each change writes one audit event with the system actor and no secret', async () => {
    const result = await createTenantWithAdmin(
      owner.db,
      { slug: slug(), name: 'Audited', adminEmail: 'ops.admin@example.com', apiKeyName: 'ci' },
      { clock },
    );
    const { audit, apiKey } = await snapshot(result.tenantId);
    expect(audit.map((e) => [e.action, e.entity_type, e.actor_id]).sort()).toEqual(
      [
        ['createApiKey', 'api_key', SYSTEM_ACTOR_ID],
        ['createTenant', 'tenant', SYSTEM_ACTOR_ID],
        ['createTenantAdmin', 'membership', SYSTEM_ACTOR_ID],
      ].sort(),
    );
    const text = JSON.stringify(audit);
    expect(text).not.toContain(result.apiKey);
    expect(text).not.toContain(String(apiKey[0]?.key_hash));
    expect(text.toLowerCase()).not.toContain('ops.admin@example.com');
    expect(audit.find((e) => e.action === 'createApiKey')?.after).toEqual({
      name: 'ci',
      scopes: ['admin'],
      revokedAt: null,
    });
    // A repeat changes nothing, so it writes nothing.
    await createTenantWithAdmin(
      owner.db,
      { slug: result.slug, name: 'Audited', adminEmail: 'ops.admin@example.com', apiKeyName: 'ci' },
      { clock },
    );
    expect((await snapshot(result.tenantId)).audit).toHaveLength(3);
  });

  it('REQ-CON-003 AC4 an invalid input is refused with CONFIG_INVALID naming the field, and nothing changes', async () => {
    const s = slug();
    const cases: [Record<string, unknown>, string][] = [
      [{ slug: 'Bad Slug', name: 'N', adminEmail: 'a@example.com' }, 'slug'],
      [{ slug: s, name: '', adminEmail: 'a@example.com' }, 'name'],
      [{ slug: s, name: 'N', adminEmail: 'not-an-email' }, 'adminEmail'],
      [{ slug: s, name: 'N', adminEmail: 'a@example.com', apiKeyName: '' }, 'apiKeyName'],
    ];
    for (const [input, field] of cases) {
      await expect(
        // biome-ignore lint/suspicious/noExplicitAny: invalid input on purpose
        createTenantWithAdmin(owner.db, input as any, { clock }),
      ).rejects.toMatchObject({ code: 'CONFIG_INVALID', details: { fields: [field] } });
    }
    expect((await snapshot(tenantIdForSlug(s))).tenant).toEqual([]);
  });

  it('REQ-SEC-005 Q-698 AC6 with apiKeyName and an assigned admin, one admin key is made, only its salted hash is stored, and a repeat makes none', async () => {
    const result = await createTenantWithAdmin(
      owner.db,
      { slug: slug(), name: 'Keyed', adminEmail: 'ops.admin@example.com', apiKeyName: 'holdout' },
      { clock },
    );
    expect(result.apiKey).toMatch(/^spur_[0-9a-f]{32}[A-Za-z0-9_-]{43}$/);
    const { apiKey } = await snapshot(result.tenantId);
    expect(apiKey).toHaveLength(1);
    const row = apiKey[0] as Record<string, unknown>;
    expect(row).toMatchObject({ name: 'holdout', scopes: ['admin'], created_by: VERIFIED });
    expect(String(row.key_hash)).toMatch(/^sha256\$/);
    expect(JSON.stringify(row)).not.toContain(result.apiKey);
    expect(await verifyApiKey(String(result.apiKey), String(row.key_hash))).toBe(true);

    const again = await createTenantWithAdmin(
      owner.db,
      {
        slug: result.slug,
        name: 'Keyed',
        adminEmail: 'ops.admin@example.com',
        apiKeyName: 'holdout',
      },
      { clock },
    );
    // Q-833: the tenant has its admin, so a repeat assigns nobody and writes nothing.
    expect(again).toEqual({
      tenantId: result.tenantId,
      slug: result.slug,
      created: false,
      adminAssigned: false,
    });
    expect((await snapshot(result.tenantId)).apiKey).toHaveLength(1);
  });

  it('REQ-SEC-005 Q-698 AC6 without an assigned admin no key is made', async () => {
    const result = await createTenantWithAdmin(
      owner.db,
      { slug: slug(), name: 'Keyless', adminEmail: 'nobody@example.com', apiKeyName: 'holdout' },
      { clock },
    );
    expect(result).not.toHaveProperty('apiKey');
    expect((await snapshot(result.tenantId)).apiKey).toEqual([]);
  });

  it('Q-698 AC1 concurrent calls for one slug create one tenant, one membership and one key', async () => {
    const s = slug();
    const input = { slug: s, name: 'Race', adminEmail: 'ops.admin@example.com', apiKeyName: 'k' };
    const results = await Promise.all(
      [1, 2, 3].map(() => createTenantWithAdmin(owner.db, input, { clock })),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(results.filter((r) => r.apiKey !== undefined)).toHaveLength(1);
    const rows = await snapshot(tenantIdForSlug(s));
    expect(rows.tenant).toHaveLength(1);
    expect(rows.membership).toHaveLength(1);
    expect(rows.apiKey).toHaveLength(1);
  });
  /** A verified user of its own, so tests that assign admins do not share one. */
  async function newUser(email: string): Promise<string> {
    const id = randomUUID();
    await owner.db.insert(appUser).values({ id, oidcSubject: randomUUID(), email, name: 'U' });
    return id;
  }

  it('Q-832 AC2 AC6 two users sharing a verified email (in another case) assign nobody: no member, no key, only the tenant audited', async () => {
    const s = slug();
    await newUser(`shared-${s}@example.com`);
    await newUser(`SHARED-${s}@Example.com`);
    const result = await createTenantWithAdmin(
      owner.db,
      { slug: s, name: 'Shared', adminEmail: `shared-${s}@example.com`, apiKeyName: 'k' },
      { clock },
    );
    expect(result).toEqual({
      tenantId: tenantIdForSlug(s),
      slug: s,
      created: true,
      adminAssigned: false,
    });
    const rows = await snapshot(result.tenantId);
    expect(rows.membership).toEqual([]);
    expect(rows.apiKey).toEqual([]);
    expect(rows.audit.map((e) => e.action)).toEqual(['createTenant']);
  });

  it('Q-832 AC6 an existing non-admin member keeps the role: adminAssigned false, no key, nothing audited', async () => {
    const s = slug();
    const email = `member-${s}@example.com`;
    const first = await createTenantWithAdmin(
      owner.db,
      { slug: s, name: 'Member', adminEmail: `nobody-${s}@example.com` },
      { clock },
    );
    const userId = await newUser(email);
    for (const role of ['viewer', 'operator', 'developer']) {
      await withTenant(owner.db, first.tenantId, (tx) =>
        tx
          .insert(membership)
          .values({ tenantId: first.tenantId, userId, role })
          .onConflictDoUpdate({ target: [membership.tenantId, membership.userId], set: { role } }),
      );
      const before = await snapshot(first.tenantId);
      const result = await createTenantWithAdmin(
        owner.db,
        { slug: s, name: 'Member', adminEmail: email, apiKeyName: 'k' },
        { clock },
      );
      expect(result).toEqual({ ...first, created: false, adminAssigned: false });
      expect(await snapshot(first.tenantId)).toEqual(before);
      expect(before.membership).toEqual([
        { tenant_id: first.tenantId, user_id: userId, role, scope: null },
      ]);
    }
  });

  it('Q-833 REQ-SEC-005 a later call with another verified email assigns no second admin and mints no key', async () => {
    const s = slug();
    const firstAdmin = await newUser(`first-${s}@example.com`);
    await newUser(`second-${s}@example.com`);
    const made = await createTenantWithAdmin(
      owner.db,
      { slug: s, name: 'Once', adminEmail: `first-${s}@example.com`, apiKeyName: 'k1' },
      { clock },
    );
    expect(made).toMatchObject({ adminAssigned: true, apiKey: expect.any(String) });
    const before = await snapshot(made.tenantId);
    const later = await createTenantWithAdmin(
      owner.db,
      { slug: s, name: 'Once', adminEmail: `second-${s}@example.com`, apiKeyName: 'k2' },
      { clock },
    );
    expect(later).toEqual({
      tenantId: made.tenantId,
      slug: s,
      created: false,
      adminAssigned: false,
    });
    expect(await snapshot(made.tenantId)).toEqual(before);
    expect(before.membership).toEqual([
      { tenant_id: made.tenantId, user_id: firstAdmin, role: 'admin', scope: null },
    ]);
  });

  it('Q-833 REQ-SEC-005 a later call naming the existing admin with a new key name mints nothing', async () => {
    const s = slug();
    await newUser(`admin-${s}@example.com`);
    const made = await createTenantWithAdmin(
      owner.db,
      { slug: s, name: 'Once', adminEmail: `admin-${s}@example.com`, apiKeyName: 'k1' },
      { clock },
    );
    const before = await snapshot(made.tenantId);
    const later = await createTenantWithAdmin(
      owner.db,
      { slug: s, name: 'Once', adminEmail: `admin-${s}@example.com`, apiKeyName: 'another' },
      { clock },
    );
    expect(later).not.toHaveProperty('apiKey');
    expect(later.adminAssigned).toBe(false);
    expect(await snapshot(made.tenantId)).toEqual(before);
    expect(before.apiKey).toHaveLength(1);
  });

  it('Q-831 Q-833 concurrent calls on an existing tenant with no admin make exactly one admin and at most one key', async () => {
    const s = slug();
    const first = await createTenantWithAdmin(
      owner.db,
      { slug: s, name: 'Race', adminEmail: `nobody-${s}@example.com` },
      { clock },
    );
    expect(first.adminAssigned).toBe(false);
    const emails = await Promise.all(
      [1, 2, 3, 4].map(async (n) => {
        const email = `racer${n}-${s}@example.com`;
        await newUser(email);
        return email;
      }),
    );
    const results = await Promise.all(
      emails.map((adminEmail, n) =>
        createTenantWithAdmin(
          owner.db,
          { slug: s, name: 'Race', adminEmail, apiKeyName: `k${n}` },
          { clock },
        ),
      ),
    );
    expect(results.filter((r) => r.adminAssigned)).toHaveLength(1);
    expect(results.filter((r) => r.apiKey !== undefined)).toHaveLength(1);
    const rows = await snapshot(first.tenantId);
    expect(rows.membership.filter((m) => m.role === 'admin')).toHaveLength(1);
    expect(rows.membership).toHaveLength(1);
    expect(rows.apiKey).toHaveLength(1);
  });
});
