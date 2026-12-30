import type { Role } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { identityProviderName, signInDomainOf } from '../src/identity-providers.ts';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import type { World } from '../src/records.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// CR-091 over the mock sources; the Postgres source, the port and DNS are covered by
// apps/api/test/identity-providers.int.test.ts, and the anonymous request path by its server test.

const [acme, globex] = I.tenant as unknown as [string, string];
const SECRET = 'oidc-client-secret-value';

/** The fixture world without acme's provider. */
const createWorld = (): World => ({ ...createMockWorld(), identityProviders: {} });

const as = (role: Role | null, world: World, tenantId: string = acme) =>
  createStubContext(world, fixedClock(), {
    ...STUB_PRINCIPAL,
    tenantId: role === null ? null : tenantId,
    role,
  });
const anonymous = (world: World) =>
  createStubContext(world, fixedClock(), {
    kind: 'anonymous',
    userId: '',
    tenantId: null,
    role: null,
  });

const PROVIDER =
  'provider { type enabled domains { domain verified txtRecordName txtRecordValue } }';
const SET = `mutation ($input: IdentityProviderInput!) {
  setTenantIdentityProvider(input: $input) { ${PROVIDER} errors { field code message } }
}`;
const ENABLE = `mutation ($enabled: Boolean!) {
  setTenantIdentityProviderEnabled(enabled: $enabled) { ${PROVIDER} errors { code } }
}`;
const CLAIM = `mutation ($domain: String!) {
  claimEmailDomain(domain: $domain) { ${PROVIDER} errors { field code message } }
}`;
const VERIFY = `mutation ($domain: String!) {
  verifyEmailDomain(domain: $domain) { ${PROVIDER} errors { field code message } }
}`;
const REMOVE = `mutation { removeTenantIdentityProvider { ${PROVIDER} errors { code } } }`;
const READ = `{ tenantIdentityProvider { type enabled domains { domain } } }`;
const OPTIONS = 'query ($email: String!) { signInOptions(email: $email) }';
const AUDIT = `{ auditEvents(filter: {}) { edges { node { action entityType before after } } } }`;

const OIDC = {
  type: 'OIDC',
  url: 'https://login.acme.example',
  clientId: 'spur',
  clientSecret: SECRET,
};

describe('WP-809 CR-091 tenant identity provider resolvers', () => {
  it('WP-809 AC1 REQ-SEC-003 an OIDC provider is set; the secret is in no response or audit entry', async () => {
    const world = createWorld();
    const result = await run(SET, { input: OIDC }, as('admin', world));
    expect(result.data?.setTenantIdentityProvider).toEqual({
      provider: { type: 'OIDC', enabled: false, domains: [] },
      errors: [],
    });
    expect(world.identityProviders?.[acme]?.name).toBe(identityProviderName(acme));
    const audit = await run(AUDIT, {}, as('admin', world));
    const entry = audit.data?.auditEvents.edges[0].node;
    expect(entry).toMatchObject({
      action: 'setTenantIdentityProvider',
      entityType: 'tenantIdentityProvider',
      after: { type: 'oidc', url: OIDC.url },
    });
    expect(JSON.stringify([result, audit, world])).not.toContain(SECRET);
  });

  it('WP-809 AC1 the generated name is spur- and the whole tenant id, within 32 characters', () => {
    expect(identityProviderName('00000000-0000-0000-0000-000000000000')).toBe(
      `spur-${'a'.repeat(26)}`,
    );
    expect(identityProviderName('FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF')).toBe(
      `spur-${'7'.repeat(25)}4`,
    );
    const [one, two] = [
      '01940000-0000-7000-8000-000000000001',
      '01940000-0000-7000-8000-000000000002',
    ];
    expect(identityProviderName(one)).not.toBe(identityProviderName(two));
    expect(identityProviderName(one.toUpperCase())).toBe(identityProviderName(one));
    expect(identityProviderName(acme)).toMatch(/^spur-[a-z2-7]{26}$/);
  });

  it('WP-809 AC2 non-https URLs, URLs with user info and wrong credentials are UserErrors', async () => {
    const world = createWorld();
    const cases: [Record<string, unknown>, string[]][] = [
      [{ ...OIDC, url: 'http://login.acme.example' }, ['input', 'url']],
      [{ ...OIDC, url: 'https://user:pw@login.acme.example' }, ['input', 'url']],
      [{ ...OIDC, url: 'https://user@login.acme.example' }, ['input', 'url']],
      [{ ...OIDC, url: 'not a url' }, ['input', 'url']],
      [{ ...OIDC, clientSecret: null }, ['input', 'clientSecret']],
      [{ ...OIDC, clientId: '  ' }, ['input', 'clientId']],
      [{ type: 'SAML', url: OIDC.url, clientSecret: SECRET }, ['input', 'clientSecret']],
    ];
    for (const [input, field] of cases) {
      const result = await run(SET, { input }, as('admin', world));
      expect(result.errors).toBeUndefined();
      const payload = result.data?.setTenantIdentityProvider;
      expect(payload.provider).toBeNull();
      expect(payload.errors.map((e: { field: string[] }) => e.field)).toContainEqual(field);
      expect(JSON.stringify(payload)).not.toContain(SECRET);
    }
    expect(world.identityProviders ?? {}).toEqual({});
  });

  it('WP-809 AC3 claimEmailDomain returns the TXT record; a bad domain is a UserError', async () => {
    const world = createWorld();
    const before = await run(CLAIM, { domain: 'acme.example' }, as('admin', world));
    expect(before.data?.claimEmailDomain.errors[0].code).toBe('NOT_FOUND');
    await run(SET, { input: OIDC }, as('admin', world));
    const claim = await run(CLAIM, { domain: ' ACME.example ' }, as('admin', world));
    const [domain] = claim.data?.claimEmailDomain.provider.domains ?? [];
    expect(domain).toMatchObject({
      domain: 'acme.example',
      verified: false,
      txtRecordName: '_spur-verify.acme.example',
    });
    expect(domain.txtRecordValue).toMatch(/^spur-verify=[A-Za-z0-9_-]{43}$/);
    for (const bad of ['acme', 'acme..example', '-acme.example', 'acme.example/x', 'a@b.example']) {
      const r = await run(CLAIM, { domain: bad }, as('admin', world));
      expect(r.data?.claimEmailDomain.errors[0]).toMatchObject({ field: ['domain'] });
    }
    const unclaimed = await run(VERIFY, { domain: 'other.example' }, as('admin', world));
    expect(unclaimed.data?.verifyEmailDomain.errors[0].code).toBe('NOT_FOUND');
  });

  it('WP-809 AC3 AC4 discovery answers only a verified domain whose provider is on', async () => {
    const world = createWorld();
    const ask = async (email: string) =>
      (await run(OPTIONS, { email }, anonymous(world))).data?.signInOptions;
    await run(SET, { input: OIDC }, as('admin', world));
    await run(CLAIM, { domain: 'acme.example' }, as('admin', world));
    expect(await ask('ann@acme.example')).toBeNull();
    await run(VERIFY, { domain: 'acme.example' }, as('admin', world));
    expect(await ask('ann@acme.example')).toBeNull();
    await run(ENABLE, { enabled: true }, as('admin', world));
    expect(await ask('Ann@ACME.example')).toBe(identityProviderName(acme));
    for (const other of ['ann@globex.example', 'not-an-email', '', '@acme.example']) {
      expect(await ask(other)).toBeNull();
    }
    // Tenant B cannot verify A's verified domain, while its own claim stands.
    await run(SET, { input: OIDC }, as('admin', world, globex));
    await run(CLAIM, { domain: 'acme.example' }, as('admin', world, globex));
    const taken = await run(VERIFY, { domain: 'acme.example' }, as('admin', world, globex));
    expect(taken.data?.verifyEmailDomain.errors[0].code).toBe('CONFLICT');
    await run(REMOVE, {}, as('admin', world));
    expect(await ask('ann@acme.example')).toBeNull();
  });

  it('WP-809 AC4 signInDomainOf answers one domain or the empty string', () => {
    expect(signInDomainOf('a@Sub.Acme.Example')).toBe('sub.acme.example');
    expect(signInDomainOf('a@b@acme.example')).toBe('acme.example');
    for (const bad of [
      '',
      'acme.example',
      '@acme.example',
      'a@',
      'a@acme',
      `a@${'x'.repeat(330)}`,
    ]) {
      expect(signInDomainOf(bad)).toBe('');
    }
  });

  it('WP-809 AC5 REQ-SEC-001 every new field but signInOptions is admin only, per tenant', async () => {
    const world = createWorld();
    await run(SET, { input: OIDC }, as('admin', world));
    const ops: [string, Record<string, unknown>][] = [
      [READ, {}],
      [SET, { input: OIDC }],
      [ENABLE, { enabled: true }],
      [REMOVE, {}],
      [CLAIM, { domain: 'acme.example' }],
      [VERIFY, { domain: 'acme.example' }],
    ];
    for (const role of ['developer', 'operator', 'viewer', null] as const) {
      for (const [op, vars] of ops) {
        const result = await run(op, vars, as(role, world));
        expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
      }
    }
    for (const [op, vars] of ops) {
      expect((await run(op, vars, anonymous(world))).errors?.[0]?.extensions?.code).toBe(
        'FORBIDDEN',
      );
    }
    // Tenant B's admin sees no provider of tenant A.
    const b = await run(READ, {}, as('admin', world, globex));
    expect(b.data?.tenantIdentityProvider).toBeNull();
    expect((await run(READ, {}, as('admin', world))).data?.tenantIdentityProvider.type).toBe(
      'OIDC',
    );
  });

  it('WP-809 AC4 an anonymous principal reaches signInOptions and nothing else', async () => {
    const world = createWorld();
    const me = await run('{ me { user { id } } }', {}, anonymous(world));
    expect(me.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    const ok = await run(OPTIONS, { email: 'a@acme.example' }, anonymous(world));
    expect(ok).toEqual({ data: { signInOptions: null } });
  });
});
