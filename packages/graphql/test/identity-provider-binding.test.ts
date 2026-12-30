import { describe, expect, it } from 'vitest';
import type { Principal } from '../src/builder.ts';
import { boundTenantOf, identityProviderName } from '../src/identity-providers.ts';
import { hashInvitationToken, INVITATION_TTL_MS, newInvitationToken } from '../src/invitations.ts';
import { createMockWorld, FIXTURE_NOW, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import type { World } from '../src/records.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// WP-810 AC2 (REQ-SEC-014, REQ-SEC-016) over the mock sources: a user who signed in through
// another tenant's provider can neither preview nor accept this tenant's invitation, and
// `inviteUser` does not match users of a domain another tenant's provider holds.

const [acme, globex] = I.tenant as unknown as [string, string];
const NEWBIE = 'a2000000-0000-4000-8000-000000000009';
const LATER = new Date(Date.parse(FIXTURE_NOW) + INVITATION_TTL_MS).toISOString();
const ACCEPT = `mutation ($token: String!) {
  acceptInvitation(token: $token) { membership { role } errors { code } }
}`;
const PREVIEW = 'query ($token: String!) { invitationPreview(token: $token) { tenantName } }';
const INVITE = `mutation ($email: String!) {
  inviteUser(email: $email, role: VIEWER) {
    invitation { email } membership { user { id } } errors { code }
  }
}`;

function worldWithInvite() {
  const world = createMockWorld();
  world.users.push({ id: NEWBIE, email: 'newbie@globex.test', name: 'Newbie' });
  const token = newInvitationToken();
  world.invitations = [
    {
      id: 'fe000000-0000-4000-8000-000000000001',
      tenantId: acme,
      email: 'newbie@globex.test',
      role: 'operator',
      invitedById: I.user[0] as string,
      createdAt: FIXTURE_NOW,
      expiresAt: LATER,
      tokenHash: hashInvitationToken(token),
      acceptedAt: null,
      revokedAt: null,
    },
  ];
  return { world, token };
}

const newbie = (world: World, identityProvider?: string) =>
  createStubContext(world, fixedClock(FIXTURE_NOW), {
    ...STUB_PRINCIPAL,
    userId: NEWBIE,
    tenantId: null,
    role: null,
    ...(identityProvider === undefined ? {} : { identityProvider }),
  } satisfies Principal);

const codeOf = (r: { errors?: readonly { extensions: unknown }[] }) =>
  (r.errors?.[0]?.extensions as { code?: string } | undefined)?.code;

describe('WP-810 REQ-SEC-016 provider names and the tenant they bind', () => {
  it('WP-810 AC1 a tenant provider name binds its tenant; others bind none', () => {
    expect(boundTenantOf(identityProviderName(acme))).toBe(acme);
    expect(boundTenantOf(identityProviderName(globex).toUpperCase())).toBe(globex);
    expect(boundTenantOf(undefined)).toBeUndefined();
    expect(boundTenantOf('ExampleIdP')).toBeUndefined();
  });

  it.each([
    'spur-',
    'spur-abc',
    `${identityProviderName(acme)}x`,
    'spur-99999999999999999999999999',
  ])(
    'WP-810 AC1 a malformed tenant provider name %s binds to no tenant at all (fail closed)',
    (name) => {
      expect(boundTenantOf(name)).toBeNull();
    },
  );
});

describe('WP-810 AC2 REQ-SEC-014 invitations and tenant providers', () => {
  it('WP-810 AC2 a user of another tenant provider gets the same NOT_FOUND on preview and accept', async () => {
    const { world, token } = worldWithInvite();
    for (const idp of [identityProviderName(globex), 'spur-broken']) {
      expect(codeOf(await run(PREVIEW, { token }, newbie(world, idp)))).toBe('NOT_FOUND');
      expect(codeOf(await run(ACCEPT, { token }, newbie(world, idp)))).toBe('NOT_FOUND');
    }
    expect(world.memberships.some((m) => m.userId === NEWBIE)).toBe(false);
    expect(world.invitations?.[0]?.acceptedAt).toBeNull();
  });

  it('WP-810 AC2 REQ-SEC-015 a bound, partner-scoped member of another tenant gets NOT_FOUND too', async () => {
    const { world, token } = worldWithInvite();
    // Partner 4 is globex's own; the user is a scoped operator there, bound to globex's provider.
    world.memberships.push({ tenantId: globex, userId: NEWBIE, role: 'operator', scope: null });
    const scoped = createStubContext(world, fixedClock(FIXTURE_NOW), {
      ...STUB_PRINCIPAL,
      userId: NEWBIE,
      tenantId: globex,
      role: 'operator',
      partnerScope: [I.partner[3] as string],
      identityProvider: identityProviderName(globex),
    });
    expect(codeOf(await run(PREVIEW, { token }, scoped))).toBe('NOT_FOUND');
    expect(codeOf(await run(ACCEPT, { token }, scoped))).toBe('NOT_FOUND');
    expect(world.invitations?.[0]?.acceptedAt).toBeNull();
  });

  it.each([
    ['the inviting tenant provider', identityProviderName(acme)],
    ['a platform provider', 'ExampleIdP'],
    ['the platform sign-in', undefined],
  ])('WP-810 AC2 AC3 a user of %s accepts as before', async (_, idp) => {
    const { world, token } = worldWithInvite();
    const r = await run(ACCEPT, { token }, newbie(world, idp));
    expect(r.errors).toBeUndefined();
    expect(r.data?.acceptInvitation).toEqual({ membership: { role: 'OPERATOR' }, errors: [] });
  });

  it('WP-810 AC2 inviteUser does not match a user of a domain held by another tenant provider', async () => {
    const world = createMockWorld();
    world.users.push({ id: NEWBIE, email: 'newbie@globex.test', name: 'Newbie' });
    world.identityProviders = {
      [globex]: {
        name: identityProviderName(globex),
        type: 'oidc',
        enabled: true,
        domains: [
          {
            domain: 'globex.test',
            verified: true,
            txtRecordName: '_spur-verify.globex.test',
            txtRecordValue: 'spur-verify=x',
          },
        ],
      },
    };
    const admin = createStubContext(world, fixedClock(FIXTURE_NOW), {
      ...STUB_PRINCIPAL,
      tenantId: acme,
      role: 'admin',
    });
    const r = await run(INVITE, { email: 'NewBie@globex.test' }, admin);
    expect(r.errors).toBeUndefined();
    // An invitation instead: accepting it checks how the person signed in.
    expect(r.data?.inviteUser).toEqual({
      invitation: { email: 'newbie@globex.test' },
      membership: null,
      errors: [],
    });
    expect(world.memberships.some((m) => m.userId === NEWBIE)).toBe(false);
    // Once that provider is off, the domain is nobody's and the email matches at once.
    const own = world.identityProviders[globex];
    if (own) own.enabled = false;
    const again = await run(INVITE, { email: 'newbie@globex.test' }, admin);
    expect(again.data?.inviteUser).toMatchObject({ membership: { user: { id: NEWBIE } } });
  });
});
