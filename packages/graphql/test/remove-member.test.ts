import { ROLES, type Role } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { createMockWorld, FIXTURE_NOW, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import type { ApiKeyRec, World } from '../src/records.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// WP-803 `removeMember` (CR-087, REQ-API-013) over the mock sources; the Postgres source, the
// row locks and the next-request refusals are covered by apps/api/test/remove-member.int.test.ts
// and packages/db/test/last-admin.int.test.ts.

const [acme, globex] = I.tenant as unknown as [string, string];
const [ada, otto] = I.user as unknown as [string, string];

const as = (role: Role | null, world: World = createMockWorld(), tenantId = acme) =>
  createStubContext(world, fixedClock(), { ...STUB_PRINCIPAL, tenantId, role });

const REMOVE = `mutation ($id: ID!) {
  removeMember(userId: $id) { deletedId errors { field code message } }
}`;

const snapshot = (world: World) =>
  JSON.stringify({ m: world.memberships, a: world.data[acme]?.auditEvents, g: world.data[globex] });

describe('WP-803 AC1 REQ-API-013 REQ-API-008 removeMember', () => {
  it('WP-803 AC1 REQ-API-013 removeMember deletes the membership and writes one audit entry with the before image', async () => {
    const world = createMockWorld();
    const audits = world.data[acme]?.auditEvents.length as number;
    const r = await run(REMOVE, { id: otto }, as('admin', world));
    expect(r.errors).toBeUndefined();
    expect(r.data?.removeMember).toEqual({ deletedId: otto, errors: [] });
    expect(world.memberships.some((m) => m.tenantId === acme && m.userId === otto)).toBe(false);
    const events = world.data[acme]?.auditEvents ?? [];
    expect(events).toHaveLength(audits + 1);
    expect(events.at(-1)).toMatchObject({
      action: 'removeMember',
      entityType: 'membership',
      entityId: otto,
      before: { userId: otto, role: 'operator' },
    });
    expect(events.at(-1)?.after ?? null).toBeNull();
  });

  it('WP-803 AC1 REQ-SEC-001 removing a member of acme leaves their other tenants alone', async () => {
    const world = createMockWorld();
    // Ada is admin of acme and viewer of globex; a second acme admin lets her be removed.
    world.memberships.push({ tenantId: acme, userId: otto, role: 'admin' });
    world.memberships.splice(
      world.memberships.findIndex(
        (m) => m.tenantId === acme && m.userId === otto && m.role === 'operator',
      ),
      1,
    );
    const r = await run(REMOVE, { id: ada }, as('admin', world));
    expect(r.data?.removeMember).toEqual({ deletedId: ada, errors: [] });
    expect(world.memberships).toContainEqual({ tenantId: globex, userId: ada, role: 'viewer' });
  });
});

describe("WP-841 AC1 AC3 AC5 removeMember revokes the member's keys in the mock world", () => {
  const key = (id: string, createdById: string, revokedAt: string | null = null): ApiKeyRec => ({
    id,
    name: `key ${id.slice(-2)}`,
    scopes: ['viewer'],
    createdById,
    lastUsedAt: null,
    revokedAt,
  });
  const K = (n: number) => `01940000-0000-7000-8000-0000000041${String(n).padStart(2, '0')}`;
  const EARLIER = '2026-12-01T00:00:00.000Z';

  it('WP-841 AC1 AC5 REQ-API-013 REQ-API-008 the live keys of the member are revoked and audited, others untouched', async () => {
    const world = createMockWorld();
    const keys = world.data[acme]?.apiKeys as ApiKeyRec[];
    keys.push(key(K(1), otto), key(K(2), otto), key(K(3), otto, EARLIER), key(K(4), ada));
    const otherTenant = key(K(5), otto);
    world.data[globex]?.apiKeys.push(otherTenant);
    const audits = world.data[acme]?.auditEvents.length as number;

    const r = await run(REMOVE, { id: otto }, as('admin', world));
    expect(r.data?.removeMember).toEqual({ deletedId: otto, errors: [] });
    const at = (id: string) => keys.find((k) => k.id === id)?.revokedAt;
    expect([K(1), K(2), K(3), K(4)].map(at)).toEqual([FIXTURE_NOW, FIXTURE_NOW, EARLIER, null]);
    expect(at(I.apiKey[0] as string)).toBeNull();
    expect(otherTenant.revokedAt).toBeNull();
    const events = (world.data[acme]?.auditEvents ?? []).slice(audits);
    expect(events.map((e) => [e.action, e.entityType, e.entityId, e.actorId])).toEqual([
      ['removeMember', 'membership', otto, ada],
      ['revokeApiKey', 'api_key', K(1), ada],
      ['revokeApiKey', 'api_key', K(2), ada],
    ]);
    expect(events[1]).toMatchObject({
      before: { name: 'key 01', scopes: ['viewer'], revokedAt: null },
      after: { name: 'key 01', scopes: ['viewer'], revokedAt: FIXTURE_NOW },
    });
  });

  it('WP-841 AC3 a last-admin refusal revokes no key', async () => {
    const world = createMockWorld();
    world.data[acme]?.apiKeys.push(key(K(6), ada));
    const before = snapshot(world);
    const r = await run(REMOVE, { id: ada }, as('admin', world));
    expect(r.data?.removeMember.errors[0]?.code).toBe('CONFIG_INVALID');
    expect(snapshot(world)).toBe(before);
    expect(world.data[acme]?.apiKeys.map((k) => k.revokedAt)).toEqual([null, null]);
  });
});

describe('WP-803 AC2 #359 the last admin stays', () => {
  it('WP-803 AC2 #359 removing the only admin answers a UserError with the last-admin message and changes nothing', async () => {
    const world = createMockWorld();
    const before = snapshot(world);
    const r = await run(REMOVE, { id: ada }, as('admin', world));
    expect(r.errors).toBeUndefined();
    expect(r.data?.removeMember).toEqual({
      deletedId: null,
      errors: [
        {
          field: ['userId'],
          code: 'CONFIG_INVALID',
          message: 'A tenant must keep at least one admin',
        },
      ],
    });
    expect(snapshot(world)).toBe(before);
  });

  it('WP-803 AC2 #359 with two admins one may be removed, then the other is the last', async () => {
    const world = createMockWorld();
    const promote = await run(
      `mutation { setRole(userId: "${otto}", role: ADMIN) { errors { code } } }`,
      {},
      as('admin', world),
    );
    expect(promote.data?.setRole.errors).toEqual([]);
    const first = await run(REMOVE, { id: ada }, as('admin', world));
    expect(first.data?.removeMember).toEqual({ deletedId: ada, errors: [] });
    const second = await run(REMOVE, { id: otto }, as('admin', world));
    expect(second.data?.removeMember.errors[0]?.code).toBe('CONFIG_INVALID');
    expect(world.memberships.filter((m) => m.tenantId === acme)).toEqual([
      { tenantId: acme, userId: otto, role: 'admin' },
    ]);
  });
});

describe('WP-803 AC4 REQ-SEC-001 who may remove, and whom', () => {
  it.each(ROLES.filter((r) => r !== 'admin'))(
    'WP-803 AC4 a %s gets FORBIDDEN and nothing changes',
    async (role) => {
      const world = createMockWorld();
      const before = snapshot(world);
      const r = await run(REMOVE, { id: otto }, as(role, world));
      expect(r.errors?.[0]?.extensions.code).toBe('FORBIDDEN');
      expect(snapshot(world)).toBe(before);
    },
  );

  it('WP-803 AC4 a caller with no tenant gets FORBIDDEN', async () => {
    const r = await run(REMOVE, { id: otto }, as(null));
    expect(r.errors?.[0]?.extensions.code).toBe('FORBIDDEN');
  });

  it.each([
    ['a user of another tenant only', otto],
    ['an unknown user', '01940000-0000-7000-8000-00000000dead'],
    ['a malformed id', 'not-a-uuid'],
  ])('WP-803 AC4 REQ-SEC-001 removing %s answers NOT_FOUND and changes nothing', async (_, id) => {
    // Otto is a member of acme only; the globex admin cannot reach him.
    const world = createMockWorld();
    world.memberships.push({
      tenantId: globex,
      userId: '01940000-0000-7000-8000-00000000beef',
      role: 'admin',
    });
    const before = snapshot(world);
    const r = await run(REMOVE, { id }, as('admin', world, globex));
    expect(r.errors?.[0]?.extensions.code).toBe('NOT_FOUND');
    expect(r.data).toBeNull();
    expect(snapshot(world)).toBe(before);
  });
});
