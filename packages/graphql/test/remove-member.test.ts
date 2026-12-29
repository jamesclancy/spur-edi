import { ROLES, type Role } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import type { World } from '../src/records.ts';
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
