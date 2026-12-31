import { identityProviderName } from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import { createAuthenticator } from '../src/auth.ts';
import { clock, FakeRepo, FakeUserinfo, gql, sign, T, testServer, verifier } from './fakes.ts';

// WP-810 AC1 AC3 (REQ-SEC-016, CR-091 section 5) with crafted tokens: a user who signed in through
// a tenant's provider uses that tenant only. Ada is admin of acme and viewer of globex.

const ME = '{ me { memberships { tenant { slug } } } }';
const PARTNERS = '{ partners(first: 1) { edges { node { id } } } }';
const ACME_IDP = identityProviderName(T.acme);
const GLOBEX_IDP = identityProviderName(T.globex);

function setup(domains: Record<string, string> = {}) {
  const repo = new FakeRepo();
  const lookups: string[] = [];
  const authenticator = createAuthenticator({
    verifier,
    repo,
    clock,
    userinfo: new FakeUserinfo(),
    profiles: repo,
    mfaPolicy: repo,
    providerForDomain: async (domain) => {
      lookups.push(domain);
      return domains[domain] ?? null;
    },
  });
  const { yoga } = testServer({ repo, authenticator });
  const call = async (query: string, claims: Record<string, unknown>, tenant?: string) =>
    gql(yoga, query, {
      authorization: `Bearer ${await sign(claims)}`,
      ...(tenant === undefined ? {} : { 'x-spur-tenant': tenant }),
    });
  return { repo, call, lookups };
}

const slugs = (body: { data?: { me?: { memberships: { tenant: { slug: string } }[] } } }) =>
  body.data?.me?.memberships.map((m) => m.tenant.slug);

describe('WP-810 AC1 REQ-SEC-016 a tenant provider binds its users to that tenant', () => {
  it('WP-810 AC1 a token of acme provider is FORBIDDEN on globex, and me lists acme only', async () => {
    const { call } = setup();
    const claims = { spur_idp: ACME_IDP };
    for (const query of [PARTNERS, ME]) {
      const refused = await call(query, claims, 'globex');
      expect(refused.status).toBe(403);
      expect(refused.body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
      expect(refused.body.data ?? null).toBeNull();
    }
    // The tenant id names globex just as well as its slug.
    const byId = await call(PARTNERS, claims, T.globex);
    expect(byId.body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    const me = await call(ME, claims);
    expect(slugs(me.body)).toEqual(['acme']);
    // With one usable membership left, acme is chosen without a header.
    const partners = await call(PARTNERS, claims);
    expect(partners.body.errors).toBeUndefined();
    expect(partners.body.data.partners.edges).toHaveLength(1);
  });

  it('WP-810 AC1 a token of globex provider reaches globex only, though the email has an acme membership', async () => {
    const { call } = setup();
    const claims = { spur_idp: GLOBEX_IDP };
    expect((await call(PARTNERS, claims, 'acme')).body.errors?.[0]?.extensions?.code).toBe(
      'FORBIDDEN',
    );
    expect(slugs((await call(ME, claims)).body)).toEqual(['globex']);
    expect((await call(PARTNERS, claims, 'globex')).body.errors).toBeUndefined();
  });

  it('WP-810 AC1 a malformed tenant provider name reaches no tenant (fail closed)', async () => {
    const { call } = setup();
    const claims = { spur_idp: 'spur-notatenant' };
    for (const tenant of ['acme', 'globex']) {
      expect((await call(PARTNERS, claims, tenant)).body.errors?.[0]?.extensions?.code).toBe(
        'FORBIDDEN',
      );
    }
    expect(slugs((await call(ME, claims)).body)).toEqual([]);
  });

  it.each([
    ['no provider claim', {}],
    ['a platform provider', { spur_idp: 'ExampleIdP' }],
  ])('WP-810 AC3 %s behaves as before: both tenants', async (_, claims) => {
    const { call } = setup();
    expect(slugs((await call(ME, claims)).body)).toEqual(['acme', 'globex']);
    for (const tenant of ['acme', 'globex']) {
      expect((await call(PARTNERS, claims, tenant)).body.errors).toBeUndefined();
    }
  });
});

describe('WP-810 SPEC-Q-1077 REQ-SEC-013 the email a tenant provider asserts', () => {
  it('WP-810 SPEC-Q-1077 is stored only for a domain that provider holds', async () => {
    const { repo, call, lookups } = setup({ 'acme.test': ACME_IDP, 'globex.test': GLOBEX_IDP });
    const stored = () => repo.users.find((u) => u.oidcSubject === 'sub-new')?.email;
    await call(ME, { sub: 'sub-new', email: 'eve@acme.test', spur_idp: ACME_IDP });
    expect(stored()).toBe('eve@acme.test');
    expect(lookups).toEqual(['acme.test']);
    // Another tenant's domain, or a domain no provider holds: no verified email at all.
    for (const email of ['ceo@globex.test', 'eve@elsewhere.test']) {
      const { repo: r, call: c } = setup({ 'globex.test': GLOBEX_IDP });
      await c(ME, { sub: 'sub-new', email, spur_idp: ACME_IDP });
      expect(r.users.find((u) => u.oidcSubject === 'sub-new')?.email).toBe('');
    }
  });

  it('WP-810 AC3 a platform user email is stored as before, with no lookup', async () => {
    const { repo, call, lookups } = setup();
    await call(ME, { sub: 'sub-new', email: 'eve@elsewhere.test', spur_idp: 'ExampleIdP' });
    expect(repo.users.find((u) => u.oidcSubject === 'sub-new')?.email).toBe('eve@elsewhere.test');
    expect(lookups).toEqual([]);
  });

  it('WP-810 SPEC-Q-1077 without the lookup wired, a tenant provider email is never trusted', async () => {
    const repo = new FakeRepo();
    const authenticator = createAuthenticator({
      verifier,
      repo,
      clock,
      userinfo: new FakeUserinfo(),
      profiles: repo,
      mfaPolicy: repo,
    });
    const { yoga } = testServer({ repo, authenticator });
    const bearer = await sign({ sub: 'sub-new', email: 'eve@acme.test', spur_idp: ACME_IDP });
    await gql(yoga, ME, { authorization: `Bearer ${bearer}` });
    expect(repo.users.find((u) => u.oidcSubject === 'sub-new')?.email).toBe('');
  });
});
