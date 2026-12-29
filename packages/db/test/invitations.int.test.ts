import { randomUUID } from 'node:crypto';
import type { Role } from '@spur/domain';
import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { appUser, invitation, membership, tenant } from '../schema/index.ts';
import { createDbClient, type DbClient } from '../src/client.ts';
import { createInvitationsRepository } from '../src/repositories/invitations.ts';
import { withTenant } from '../src/tenant.ts';
import { migratedDatabase } from './helpers.ts';

// WP-804 (CR-089, REQ-SEC-014): the invitation repository and its token lookup, as spur_app under
// row-level security on a migrated Testcontainers PostgreSQL.

const db = await migratedDatabase();
const owner: DbClient = createDbClient(db.owner);
const app: DbClient = createDbClient({ ...db.app, max: 4 });
const repo = createInvitationsRepository(app.db);
const NOW = new Date('2026-12-29T10:00:00Z');
const DAY = 86_400_000;

afterAll(async () => {
  await app.close();
  await owner.close();
});

/** A tenant with one admin, and one more user who belongs to no tenant. */
async function setup() {
  const tenantId = randomUUID();
  const [admin, invitee] = [randomUUID(), randomUUID()];
  await owner.db
    .insert(appUser)
    .values([admin, invitee].map((id) => ({ id, oidcSubject: id, email: '', name: '' })));
  await withTenant(owner.db, tenantId, async (tx) => {
    await tx.insert(tenant).values({
      id: tenantId,
      slug: `t-${tenantId.slice(0, 8)}`,
      name: 'Invite Co',
      settings: {},
      createdAt: NOW,
    });
    await tx.insert(membership).values({ tenantId, userId: admin, role: 'admin' });
  });
  return { tenantId, admin, invitee };
}

const create = async (
  tenantId: string,
  invitedBy: string,
  email = 'new@x.test',
  role: Role = 'viewer',
) => {
  const tokenHash = `sha256$${randomUUID()}`;
  const row = await withTenant(app.db, tenantId, (tx) =>
    repo.insert(tx, {
      id: randomUUID(),
      tenantId,
      email,
      role,
      tokenHash,
      invitedBy,
      createdAt: NOW,
      expiresAt: new Date(NOW.getTime() + 7 * DAY),
    }),
  );
  return { ...row, tokenHash };
};
/** The token hash of the tenant's only invitation, read by the owner. */
const hashIn = (tenantId: string) =>
  withTenant(owner.db, tenantId, async (tx) => {
    const [row] = await tx.select({ h: invitation.tokenHash }).from(invitation);
    return row?.h as string;
  });
const accept = (
  tenantId: string,
  inv: { id: string; tokenHash: string },
  userId: string,
  at = NOW,
) => withTenant(app.db, tenantId, (tx) => repo.accept(tx, inv.id, inv.tokenHash, userId, at));
const membersOf = (tenantId: string) =>
  withTenant(owner.db, tenantId, (tx) => tx.select({ userId: membership.userId }).from(membership));

describe('WP-804 CR-089 invitation repository', () => {
  it('WP-804 AC1 REQ-SEC-014 the token lookup finds one row by hash before a tenant is chosen', async () => {
    const { tenantId, admin } = await setup();
    const created = await create(tenantId, admin);
    const hash = await hashIn(tenantId);
    expect(await repo.byTokenHash(hash)).toMatchObject({
      id: created.id,
      tenantId,
      tokenHash: hash,
    });
    expect(await repo.byTokenHash('sha256$unknown')).toBeNull();
    expect(await repo.byTokenHash('')).toBeNull();
    // Outside the function spur_app sees no invitation without a tenant (REQ-SEC-001).
    const { rows } = await app.db.execute(sql`SELECT count(*)::int AS n FROM invitation`);
    expect(rows[0]?.n).toBe(0);
  });

  it('WP-804 AC3 accept adds the invited role and marks the invitation accepted, once', async () => {
    const { tenantId, admin, invitee } = await setup();
    const created = await create(tenantId, admin, 'new@x.test', 'operator');
    const done = await accept(tenantId, created, invitee);
    expect(done).toMatchObject({ role: 'operator', tenantName: 'Invite Co' });
    expect(done?.invitation).toMatchObject({ acceptedBy: invitee, acceptedAt: NOW });
    expect(await accept(tenantId, created, invitee)).toBeNull();
    expect(await withTenant(app.db, tenantId, (tx) => repo.listPending(tx))).toEqual([]);
  });

  it('WP-804 AC3 Q-965 an existing membership is left unchanged and the invitation accepted', async () => {
    const { tenantId, admin } = await setup();
    const created = await create(tenantId, admin, 'boss@x.test', 'viewer');
    expect(await accept(tenantId, created, admin)).toMatchObject({ role: 'admin' });
  });

  it('WP-804 AC3 an expired or revoked invitation is not accepted and adds no membership', async () => {
    const { tenantId, admin, invitee } = await setup();
    const expired = await create(tenantId, admin, 'late@x.test');
    expect(await accept(tenantId, expired, invitee, new Date(NOW.getTime() + 7 * DAY))).toBeNull();
    const revoked = await create(tenantId, admin, 'gone@x.test');
    await withTenant(app.db, tenantId, (tx) => repo.revoke(tx, revoked.id, NOW));
    expect(await accept(tenantId, revoked, invitee)).toBeNull();
    expect(await membersOf(tenantId)).toEqual([{ userId: admin }]);
  });

  it('WP-804 CR-089 one pending invitation per tenant and email; a revoked one frees the email', async () => {
    const { tenantId, admin } = await setup();
    const first = await create(tenantId, admin, 'dup@x.test');
    await expect(create(tenantId, admin, 'dup@x.test')).rejects.toMatchObject({
      cause: { code: '23505' },
    });
    await withTenant(app.db, tenantId, (tx) => repo.revoke(tx, first.id, NOW));
    await expect(create(tenantId, admin, 'dup@x.test')).resolves.toMatchObject({
      email: 'dup@x.test',
    });
  });

  it('WP-804 AC5 renew replaces the hash, so the old one finds nothing', async () => {
    const { tenantId, admin } = await setup();
    const created = await create(tenantId, admin);
    const old = await hashIn(tenantId);
    await withTenant(app.db, tenantId, (tx) =>
      repo.renew(tx, created.id, 'sha256$renewed', new Date(NOW.getTime() + 8 * DAY)),
    );
    expect(await repo.byTokenHash(old)).toBeNull();
    expect(await repo.byTokenHash('sha256$renewed')).toMatchObject({ id: created.id });
  });

  it('WP-804 AC3 REQ-SEC-014 two concurrent accepts of one invitation: exactly one wins', async () => {
    const { tenantId, admin, invitee } = await setup();
    const other = randomUUID();
    await owner.db.insert(appUser).values({ id: other, oidcSubject: other, email: '', name: '' });
    const created = await create(tenantId, admin, 'new@x.test', 'operator');
    const results = await Promise.all([
      accept(tenantId, created, invitee),
      accept(tenantId, created, other),
    ]);
    const winners = results.filter((r) => r !== null);
    expect(winners).toHaveLength(1);
    const winner = winners[0]?.invitation.acceptedBy;
    expect((await membersOf(tenantId)).map((m) => m.userId).sort()).toEqual([admin, winner].sort());
  });

  it('WP-804 AC5 REQ-SEC-014 an accept with the hash from before a resend finds nothing', async () => {
    const { tenantId, admin, invitee } = await setup();
    const created = await create(tenantId, admin);
    await withTenant(app.db, tenantId, (tx) =>
      repo.renew(tx, created.id, 'sha256$resent', new Date(NOW.getTime() + 8 * DAY)),
    );
    expect(await accept(tenantId, created, invitee)).toBeNull();
    expect(await membersOf(tenantId)).toEqual([{ userId: admin }]);
    expect(
      await accept(tenantId, { id: created.id, tokenHash: 'sha256$resent' }, invitee),
    ).not.toBeNull();
  });
});
