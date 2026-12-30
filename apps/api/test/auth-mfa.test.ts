import { describe, expect, it } from 'vitest';
import { createAuthenticator } from '../src/auth.ts';
import { clock, FakeRepo, FakeUserinfo, gql, sign, T, testServer, verifier } from './fakes.ts';

// CR-041, REQ-SEC-002: the per-request MFA check after the tenant scope is known. Ada is admin of
// acme and viewer of globex; acme requires MFA in these tests unless a test says otherwise.

const ME = '{ me { user { id } } }';
const PARTNERS = '{ partners(first: 1) { edges { node { id } } } }';

function setup(mfaTenants: string[] = [T.acme]) {
  const repo = new FakeRepo();
  for (const tenant of mfaTenants) repo.mfaTenants.add(tenant);
  const { yoga } = testServer({ repo });
  const call = async (
    query: string,
    claims: Record<string, unknown> | null,
    headers: Record<string, string> = {},
  ) =>
    gql(yoga, query, {
      ...(claims === null ? {} : { authorization: `Bearer ${await sign(claims)}` }),
      ...headers,
    });
  return { repo, call };
}

const refusal = (body: { errors?: { message: string; extensions?: object }[] }) => ({
  message: body.errors?.[0]?.message,
  extensions: body.errors?.[0]?.extensions,
});

const MFA_REFUSAL = {
  message: 'This tenant requires multi-factor sign-in. Turn on MFA and sign in again.',
  extensions: { code: 'FORBIDDEN', reason: 'MFA_REQUIRED' },
};

describe('CR-041 REQ-SEC-002 per-request MFA check', () => {
  it('WP-711 AC1 a user token without amr is refused for a tenant that requires MFA, on every operation', async () => {
    const { call } = setup();
    for (const claims of [{}, { amr: ['pwd'] }, { amr: 'mfa' }, { amr: ['MFA'] }]) {
      for (const query of [ME, PARTNERS]) {
        const { status, body } = await call(query, claims, { 'x-spur-tenant': 'acme' });
        expect(status).toBe(403);
        expect(refusal(body)).toEqual(MFA_REFUSAL);
        expect(body.data ?? null).toBeNull();
      }
    }
  });

  it('WP-711 AC1 the same user without MFA reaches another tenant that does not require it', async () => {
    const { call } = setup();
    const { status, body } = await call(PARTNERS, {}, { 'x-spur-tenant': 'globex' });
    expect(status).toBe(200);
    expect(body.errors).toBeUndefined();
  });

  it('WP-711 AC1 the tenant chosen by the only membership is checked too (no tenant header)', async () => {
    const { repo, call } = setup();
    repo.memberships = repo.memberships.filter((m) => m.tenantId === T.acme);
    const { status, body } = await call(PARTNERS, {});
    expect(status).toBe(403);
    expect(refusal(body)).toEqual(MFA_REFUSAL);
  });

  it('WP-711 AC1 the tenant is matched by id as well as by slug', async () => {
    const { call } = setup();
    const { body } = await call(PARTNERS, {}, { 'x-spur-tenant': T.acme.toUpperCase() });
    expect(refusal(body)).toEqual(MFA_REFUSAL);
  });

  it.each([[['mfa']], [['pwd', 'otp']], [['hwk']]])(
    'WP-711 AC2 a token with amr %j passes',
    async (amr) => {
      const { call } = setup();
      const { status, body } = await call(PARTNERS, { amr }, { 'x-spur-tenant': 'acme' });
      expect(status).toBe(200);
      expect(body.errors).toBeUndefined();
      expect(body.data.partners.edges.length).toBe(1);
    },
  );

  it('WP-711 AC2 CR-041 open point 4 an API key passes whatever the setting', async () => {
    const { repo, call } = setup();
    for (const raw of [repo.rawKeys.viewerByAdmin, repo.rawKeys.adminByAdmin]) {
      const viaHeader = await call(PARTNERS, null, { 'x-api-key': raw });
      expect(viaHeader.status).toBe(200);
      expect(viaHeader.body.errors).toBeUndefined();
      const viaBearer = await call(PARTNERS, null, { authorization: `Bearer ${raw}` });
      expect(viaBearer.body.errors).toBeUndefined();
    }
  });

  it('WP-711 AC8 REQ-SEC-001 the setting of tenant A never affects tenant B, either way round', async () => {
    const onlyGlobex = setup([T.globex]);
    const acme = await onlyGlobex.call(PARTNERS, {}, { 'x-spur-tenant': 'acme' });
    expect(acme.body.errors).toBeUndefined();
    const globex = await onlyGlobex.call(PARTNERS, {}, { 'x-spur-tenant': 'globex' });
    expect(refusal(globex.body)).toEqual(MFA_REFUSAL);
    const none = setup([]);
    for (const tenant of ['acme', 'globex']) {
      const { body } = await none.call(PARTNERS, {}, { 'x-spur-tenant': tenant });
      expect(body.errors).toBeUndefined();
    }
  });

  it('WP-711 AC1 a user with several tenants and none chosen sees only me, as before', async () => {
    const { call } = setup();
    const { body } = await call('{ me { memberships { tenant { slug mfaRequired } } } }', {});
    expect(body.errors).toBeUndefined();
    expect(body.data.me.memberships).toEqual([
      { tenant: { slug: 'acme', mfaRequired: true } },
      { tenant: { slug: 'globex', mfaRequired: false } },
    ]);
    const partners = await call(PARTNERS, {});
    expect(partners.body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    expect(partners.body.errors?.[0]?.extensions?.reason).toBeUndefined();
  });

  it('WP-711 REQ-SEC-002 the check fails closed: a policy lookup that fails refuses the request', async () => {
    const repo = new FakeRepo();
    const auth = createAuthenticator({
      verifier,
      repo,
      clock,
      userinfo: new FakeUserinfo(),
      profiles: repo,
      mfaPolicy: {
        mfaRequired: async () => {
          throw new Error('database unavailable');
        },
        mcpPayloadAccess: async () => false,
      },
    });
    const headers = new Headers({
      authorization: `Bearer ${await sign({ amr: ['pwd'] })}`,
      'x-spur-tenant': 'acme',
    });
    await expect(auth.authenticate(headers)).rejects.toThrow('database unavailable');
  });

  it('WP-711 CR-041 a session with MFA carries principal.mfa true; one without, false', async () => {
    const repo = new FakeRepo();
    const auth = createAuthenticator({
      verifier,
      repo,
      clock,
      userinfo: new FakeUserinfo(),
      profiles: repo,
      mfaPolicy: repo,
    });
    const session = async (claims: Record<string, unknown>) =>
      auth.authenticate(
        new Headers({ authorization: `Bearer ${await sign(claims)}`, 'x-spur-tenant': 'acme' }),
      );
    expect((await session({ amr: ['mfa'] })).principal.mfa).toBe(true);
    expect((await session({})).principal.mfa).toBe(false);
    const key = await auth.authenticate(new Headers({ 'x-api-key': repo.rawKeys.adminByAdmin }));
    expect(key.principal.mfa).toBeUndefined();
  });
});
