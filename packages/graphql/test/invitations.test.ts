import type { Role } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import type { Principal } from '../src/builder.ts';
import { hashInvitationToken, INVITATION_TTL_MS, newInvitationToken } from '../src/invitations.ts';
import { createMockWorld, FIXTURE_NOW, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import type { World } from '../src/records.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// WP-804 (CR-089, REQ-API-017, REQ-SEC-014) over the mock sources: the resolvers' checks, roles
// and answers. The Postgres source, the email and the daily limit are covered by
// apps/api/test/invitations.int.test.ts and packages/db/test/invitations.int.test.ts.

const [acme] = I.tenant as unknown as [string];
const [ada, otto] = I.user as unknown as [string, string];
const NEWBIE = 'a2000000-0000-4000-8000-000000000009';
const LATER = new Date(Date.parse(FIXTURE_NOW) + INVITATION_TTL_MS).toISOString();

const ctxOf = (world: World, principal: Partial<Principal>, now = FIXTURE_NOW) =>
  createStubContext(world, fixedClock(now), { ...STUB_PRINCIPAL, ...principal });
const as = (role: Role | null, world: World, tenantId: string | null = acme) =>
  ctxOf(world, { tenantId, role });

/** A world with a user who belongs to no tenant, and an acme invitation for their email. */
function worldWithInvite(email = 'Newbie@Example.test', role: Role = 'operator') {
  const world = createMockWorld();
  world.users.push({ id: NEWBIE, email: 'newbie@example.test', name: 'Newbie' });
  const token = newInvitationToken();
  world.invitations = [
    {
      id: 'fe000000-0000-4000-8000-000000000001',
      tenantId: acme,
      email: email.toLowerCase(),
      role,
      invitedById: ada,
      createdAt: FIXTURE_NOW,
      expiresAt: LATER,
      tokenHash: hashInvitationToken(token),
      acceptedAt: null,
      revokedAt: null,
    },
  ];
  return { world, token, id: 'fe000000-0000-4000-8000-000000000001' };
}
const newbie = (world: World, now = FIXTURE_NOW) =>
  ctxOf(world, { userId: NEWBIE, tenantId: null, role: null }, now);

const INVITE = `mutation ($email: String!, $role: Role!) {
  inviteUser(email: $email, role: $role) {
    invitation { id email role expiresAt invitedBy { id } }
    membership { role user { id } }
    errors { field code message }
  }
}`;
const ACCEPT = `mutation ($token: String!) {
  acceptInvitation(token: $token) {
    invitation { id } membership { role tenant { name } user { id } } errors { code }
  }
}`;
const PREVIEW = `query ($token: String!) {
  invitationPreview(token: $token) { tenantName role expiresAt }
}`;
const LIST = '{ invitations { id email role createdAt expiresAt } }';
const RESEND = `mutation ($id: ID!) {
  resendInvitation(id: $id) { invitation { id expiresAt } errors { code } }
}`;
const REVOKE = 'mutation ($id: ID!) { revokeInvitation(id: $id) { deletedId errors { code } } }';

/** The error of a refused token: code and message, which must not differ between causes. */
const refusal = (r: { errors?: readonly { message: string; extensions: unknown }[] }) => {
  expect(r.errors).toHaveLength(1);
  const [e] = r.errors ?? [];
  return { message: e?.message, code: (e?.extensions as { code?: string } | undefined)?.code };
};
const NOT_FOUND = { message: 'Invitation not found', code: 'NOT_FOUND' };

describe('WP-804 inviteUser (CR-089)', () => {
  it('WP-804 AC2 CR-039 an email of a verified user adds the membership at once', async () => {
    const world = createMockWorld();
    world.users.push({ id: NEWBIE, email: 'newbie@example.test', name: 'Newbie' });
    const r = await run(
      INVITE,
      { email: 'NEWBIE@example.test', role: 'VIEWER' },
      as('admin', world),
    );
    expect(r.errors).toBeUndefined();
    expect(r.data?.inviteUser).toEqual({
      invitation: null,
      membership: { role: 'VIEWER', user: { id: NEWBIE } },
      errors: [],
    });
    expect(world.invitations?.some((i) => i.email === 'newbie@example.test')).toBe(false);
  });

  it('WP-804 AC1 REQ-API-017 an unknown email creates one 7-day invitation, listed for admins', async () => {
    const world = createMockWorld();
    const r = await run(
      INVITE,
      { email: ' Someone@Example.TEST ', role: 'OPERATOR' },
      as('admin', world),
    );
    expect(r.data?.inviteUser).toMatchObject({
      invitation: { email: 'someone@example.test', role: 'OPERATOR', expiresAt: LATER },
      membership: null,
      errors: [],
    });
    expect(r.data?.inviteUser.invitation.invitedBy).toEqual({ id: ada });
    const list = await run(LIST, {}, as('admin', world));
    // Newest first, before the fixture's pending invitation.
    expect(list.data?.invitations).toEqual([
      expect.objectContaining({ email: 'someone@example.test', role: 'OPERATOR' }),
      expect.objectContaining({ id: I.invitation[0] }),
    ]);
    const again = await run(
      INVITE,
      { email: 'someone@example.test', role: 'VIEWER' },
      as('admin', world),
    );
    expect(again.data?.inviteUser.errors).toEqual([
      expect.objectContaining({ field: ['email'], code: 'CONFLICT' }),
    ]);
    // Q-1014 point 3: an expired invitation is not pending, so a new invite replaces it.
    const renewed = await run(
      INVITE,
      { email: 'someone@example.test', role: 'VIEWER' },
      ctxOf(world, { tenantId: acme, role: 'admin' }, LATER),
    );
    expect(renewed.data?.inviteUser.errors).toEqual([]);
    const mine = world.invitations?.filter((i) => i.email === 'someone@example.test');
    expect(mine?.map((i) => [i.role, i.revokedAt])).toEqual([
      ['operator', LATER],
      ['viewer', null],
    ]);
  });
});

describe('WP-804 AC3 AC4 acceptInvitation and invitationPreview (REQ-SEC-014)', () => {
  it('WP-804 AC4 the preview names the tenant, role and expiry for the invited user', async () => {
    const { world, token } = worldWithInvite();
    const r = await run(PREVIEW, { token }, newbie(world));
    expect(r.errors).toBeUndefined();
    expect(r.data?.invitationPreview).toEqual({
      tenantName: 'Acme Corp',
      role: 'OPERATOR',
      expiresAt: LATER,
    });
  });

  it('WP-804 AC3 the invited user (email case ignored) gets the membership once', async () => {
    const { world, token, id } = worldWithInvite('NewBie@Example.Test');
    const r = await run(ACCEPT, { token }, newbie(world));
    expect(r.errors).toBeUndefined();
    expect(r.data?.acceptInvitation).toEqual({
      invitation: { id },
      membership: { role: 'OPERATOR', tenant: { name: 'Acme Corp' }, user: { id: NEWBIE } },
      errors: [],
    });
    expect(world.memberships).toContainEqual({
      tenantId: acme,
      userId: NEWBIE,
      role: 'operator',
      scope: null,
    });
    expect(world.data[acme]?.auditEvents.at(-1)).toMatchObject({
      action: 'acceptInvitation',
      actorId: NEWBIE,
      entityId: id,
    });
    expect(refusal(await run(ACCEPT, { token }, newbie(world)))).toEqual(NOT_FOUND);
  });

  it('WP-804 AC3 AC4 wrong, revoked and expired tokens and the wrong user get one NOT_FOUND', async () => {
    type Case = {
      prepare?: (w: World, id: string) => Promise<unknown>;
      token?: string;
      ctx?: (w: World) => ReturnType<typeof newbie>;
    };
    const cases: Record<string, Case> = {
      'wrong token': { token: newInvitationToken() },
      'malformed token': { token: 'short' },
      revoked: { prepare: (w, id) => run(REVOKE, { id }, as('admin', w)) },
      expired: { ctx: (w) => newbie(w, LATER) },
      'no verified email': {
        prepare: async (w) => {
          (w.users.find((u) => u.id === NEWBIE) as { email: string }).email = '';
        },
      },
      'another email': { ctx: (w) => ctxOf(w, { userId: otto, tenantId: null, role: null }) },
      'an API key': {
        ctx: (w) => ctxOf(w, { kind: 'api-key', userId: NEWBIE, tenantId: null, role: null }),
      },
    };
    for (const [name, c] of Object.entries(cases)) {
      const { world, token, id } = worldWithInvite();
      await c.prepare?.(world, id);
      const vars = { token: c.token ?? token };
      const ctx = () => (c.ctx ?? newbie)(world);
      expect(refusal(await run(PREVIEW, vars, ctx())), `preview: ${name}`).toEqual(NOT_FOUND);
      expect(refusal(await run(ACCEPT, vars, ctx())), name).toEqual(NOT_FOUND);
      expect(
        world.memberships.some((m) => m.userId === NEWBIE),
        name,
      ).toBe(false);
    }
  });
});

describe('WP-804 AC5 AC8 admin operations', () => {
  it('WP-804 AC5 REQ-SEC-008 resend voids the old token; revoke voids the invitation; both audited without it', async () => {
    const { world, token, id } = worldWithInvite();
    const resent = await run(RESEND, { id }, as('admin', world));
    expect(resent.data?.resendInvitation).toEqual({
      invitation: { id, expiresAt: LATER },
      errors: [],
    });
    expect(refusal(await run(PREVIEW, { token }, newbie(world)))).toEqual(NOT_FOUND);
    const revoked = await run(REVOKE, { id }, as('admin', world));
    expect(revoked.data?.revokeInvitation).toEqual({ deletedId: id, errors: [] });
    expect((await run(LIST, {}, as('admin', world))).data?.invitations).toEqual([]);
    const events = (world.data[acme]?.auditEvents ?? []).filter(
      (e) => e.entityType === 'invitation',
    );
    expect(events.map((e) => e.action)).toEqual(['resendInvitation', 'revokeInvitation']);
    const text = JSON.stringify(events);
    expect(text).not.toContain(token);
    expect(text).not.toMatch(/sha256\$|token/i);
    expect(refusal(await run(REVOKE, { id }, as('admin', world))).code).toBe('NOT_FOUND');
  });

  it('WP-804 AC8 only admins call the admin operations; any signed-in user previews and accepts', async () => {
    const { world, token, id } = worldWithInvite();
    for (const role of ['developer', 'operator', 'viewer', null] as const) {
      for (const [doc, vars] of [
        [LIST, {}],
        [RESEND, { id }],
        [REVOKE, { id }],
        [INVITE, { email: 'x@example.test', role: 'VIEWER' }],
      ] as const) {
        expect(refusal(await run(doc, vars, as(role, world))).code, `${role} ${doc}`).toBe(
          'FORBIDDEN',
        );
      }
    }
    expect((await run(PREVIEW, { token }, newbie(world))).errors).toBeUndefined();
    expect((await run(ACCEPT, { token }, newbie(world))).errors).toBeUndefined();
  });
});
