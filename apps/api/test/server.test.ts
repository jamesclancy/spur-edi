import { generateApiKeyFor } from '@spur/db';
import { SpurError } from '@spur/domain';
import { FIXTURE_IDS } from '@spur/graphql';
import { generateKeyPair } from 'jose';
import { describe, expect, it } from 'vitest';
import { createAuthenticator, effectiveKeyRole } from '../src/auth.ts';
import {
  clock,
  FakeRepo,
  FakeUserinfo,
  gql,
  KEY_IDS,
  NOW,
  sign,
  T,
  testServer,
  U,
  verifier,
} from './fakes.ts';

const ME = '{ me { user { id email } memberships { role tenant { id slug name } } } }';
const PARTNERS = '{ partners { edges { node { id code } } } }';
const UPSERT_PARTNER =
  'mutation { upsertPartner(input: { code: "NEW", name: "New" }) { partner { code } errors { code } } }';
const other = await generateKeyPair('RS256');
const bearer = async (claims = {}) => ({ authorization: `Bearer ${await sign(claims)}` });
const codes = (body: { errors?: { extensions: { code: string } }[] }) =>
  body.errors?.map((e) => e.extensions.code);

describe('AC1 REQ-API-003 REQ-SEC-002 OIDC bearer tokens', () => {
  const { yoga } = testServer();
  const seconds = (d: Date) => Math.floor(d.getTime() / 1000);

  it.each([
    ['no credentials', async () => ({})],
    ['an expired JWT', () => bearer({ exp: seconds(NOW) - 5 })],
    [
      'a wrongly signed JWT',
      async () => ({ authorization: `Bearer ${await sign({}, other.privateKey)}` }),
    ],
    ['a wrong-audience JWT', () => bearer({ aud: 'not-spur' })],
    ['a malformed JWT', async () => ({ authorization: 'Bearer abc.def.ghi' })],
    ['a non-bearer scheme', async () => ({ authorization: 'Basic YTpi' })],
  ])('REQ-API-003 %s gets UNAUTHENTICATED and no data', async (_, headers) => {
    const { status, body } = await gql(yoga, ME, await headers());
    expect(codes(body)).toEqual(['UNAUTHENTICATED']);
    expect(body.data).toBeUndefined();
    expect(status).toBe(401);
  });

  it('REQ-SEC-002 a valid token is accepted', async () => {
    const { body } = await gql(yoga, ME, await bearer());
    expect(body.errors).toBeUndefined();
    expect(body.data.me.user).toEqual({ id: U.ada, email: 'ada@acme.test' });
  });

  it('REQ-API-004 an identity provider outage is INTERNAL, not UNAUTHENTICATED', async () => {
    const failing = testServer({
      authenticator: {
        authenticate: async () => {
          throw new SpurError('INTERNAL', 'OIDC discovery failed at http://10.0.0.1');
        },
      },
    });
    const { body } = await gql(failing.yoga, ME, await bearer());
    expect(codes(body)).toEqual(['INTERNAL']);
    expect(JSON.stringify(body)).not.toContain('10.0.0.1');
  });
});

describe('AC14 AC3 Q-070 REQ-SEC-001 tenant and memberships', () => {
  it('Q-070 me returns the user and every membership across tenants, before a tenant is chosen', async () => {
    const { yoga } = testServer();
    const { body } = await gql(yoga, ME, await bearer());
    expect(body.data.me.memberships).toEqual([
      { role: 'ADMIN', tenant: { id: T.acme, slug: 'acme', name: 'Acme' } },
      { role: 'VIEWER', tenant: { id: T.globex, slug: 'globex', name: 'Globex' } },
    ]);
  });

  it('Q-070 a user of several tenants without the header may call only me', async () => {
    const { yoga } = testServer();
    const { body } = await gql(yoga, PARTNERS, await bearer());
    expect(codes(body)).toEqual(['FORBIDDEN']);
  });

  it('Q-070 a user with one membership acts in it without the header', async () => {
    const { yoga } = testServer();
    const { body } = await gql(yoga, PARTNERS, await bearer({ sub: 'sub-bob' }));
    expect(body.errors).toBeUndefined();
    expect(body.data.partners.edges.length).toBeGreaterThan(0);
  });

  it.each([['acme'], [T.acme], [T.acme.toUpperCase()]])(
    'Q-070 x-spur-tenant %s selects a tenant of the caller',
    async (tenant) => {
      const { yoga } = testServer();
      const { body } = await gql(yoga, UPSERT_PARTNER, {
        ...(await bearer()),
        'x-spur-tenant': tenant,
      });
      expect(body.data.upsertPartner).toEqual({ partner: { code: 'NEW' }, errors: [] });
    },
  );

  it('REQ-SEC-001 naming a tenant the user is not a member of is FORBIDDEN', async () => {
    const { yoga } = testServer();
    const headers = { ...(await bearer({ sub: 'sub-bob' })), 'x-spur-tenant': 'globex' };
    const { status, body } = await gql(yoga, ME, headers);
    expect(codes(body)).toEqual(['FORBIDDEN']);
    expect(body.data).toBeUndefined();
    expect(status).toBe(403);
  });

  it('REQ-SEC-001 the role is the one of the selected tenant', async () => {
    const { yoga } = testServer();
    const headers = { ...(await bearer()), 'x-spur-tenant': 'globex' };
    const { body } = await gql(yoga, UPSERT_PARTNER, headers);
    expect(codes(body)).toEqual(['FORBIDDEN']);
  });

  it('REQ-SEC-001 a tenant or record id in variables never changes the tenant scope', async () => {
    const { yoga, logger } = testServer();
    const globexPartner = FIXTURE_IDS.partner[3];
    const headers = { ...(await bearer()), 'x-spur-tenant': 'acme' };
    const { body } = await gql(
      yoga,
      'query ($id: ID!, $tenantId: ID) { partner(id: $id) { id } partners(filter: { groupId: $tenantId }) { edges { node { id } } } }',
      headers,
      { id: globexPartner, tenantId: T.globex },
    );
    expect(body.data.partner).toBeNull();
    expect(logger.lines.at(-1)?.data?.tenantId).toBe(T.acme);
  });

  it('Q-070 a first sign-in provisions the user once', async () => {
    const repo = new FakeRepo();
    const { yoga } = testServer({ repo });
    const headers = await bearer({ sub: 'sub-new', email: 'new@x.test', name: undefined });
    await gql(yoga, ME, headers);
    const { body } = await gql(yoga, ME, headers);
    expect(repo.users.filter((u) => u.oidcSubject === 'sub-new')).toHaveLength(1);
    expect(body.data.me).toMatchObject({ user: { email: 'new@x.test' }, memberships: [] });
  });
});

describe('AC2 AC5 REQ-SEC-005 Q-071 API keys', () => {
  it.each([
    ['Authorization: Bearer', (k: string) => ({ authorization: `Bearer ${k}` })],
    ['x-api-key', (k: string) => ({ 'x-api-key': k })],
  ])('REQ-SEC-005 a valid key authenticates via %s and records last use', async (_, header) => {
    const { yoga, repo } = testServer();
    const { body } = await gql(yoga, PARTNERS, header(repo.rawKeys.adminByAdmin));
    expect(body.errors).toBeUndefined();
    expect(repo.keys.find((k) => k.id === KEY_IDS.adminByAdmin)?.lastUsedAt).toEqual(NOW);
  });

  it.each([
    ['revoked', (r: FakeRepo) => r.rawKeys.revoked],
    ['unknown', () => generateApiKeyFor('01940000-0000-7000-8000-00000000dead')],
    ['tampered', (r: FakeRepo) => `${r.rawKeys.adminByAdmin.slice(0, -2)}xx`],
    ['badly formed', () => 'spur_nonsense'],
  ])('REQ-SEC-005 a %s key gets UNAUTHENTICATED', async (_, key) => {
    const { yoga, repo } = testServer();
    const { body } = await gql(yoga, PARTNERS, { 'x-api-key': key(repo) });
    expect(codes(body)).toEqual(['UNAUTHENTICATED']);
  });

  it('Q-071 a key whose creator left the tenant gets UNAUTHENTICATED', async () => {
    const repo = new FakeRepo();
    repo.memberships = repo.memberships.filter(
      (m) => !(m.userId === U.ada && m.tenantId === T.acme),
    );
    const { yoga } = testServer({ repo });
    const { body } = await gql(yoga, PARTNERS, { 'x-api-key': repo.rawKeys.adminByAdmin });
    expect(codes(body)).toEqual(['UNAUTHENTICATED']);
  });

  it('Q-071 AC5 a viewer-scoped key of an admin is held to viewer', async () => {
    const { yoga, repo } = testServer();
    const headers = { 'x-api-key': repo.rawKeys.viewerByAdmin, 'x-spur-tenant': 'globex' };
    expect((await gql(yoga, PARTNERS, headers)).body.errors).toBeUndefined();
    expect(codes((await gql(yoga, UPSERT_PARTNER, headers)).body)).toEqual(['FORBIDDEN']);
  });

  it('Q-071 a key acts with the lower of its highest scope and its creator role', () => {
    expect(effectiveKeyRole(['admin'], 'operator')).toBe('operator');
    expect(effectiveKeyRole(['viewer', 'developer'], 'admin')).toBe('developer');
    expect(effectiveKeyRole(['artifacts:read'], 'admin')).toBeNull();
    expect(effectiveKeyRole([], 'admin')).toBeNull();
  });

  it("REQ-SEC-001 an API key's me lists only the key's tenant", async () => {
    const { yoga, repo } = testServer();
    const { body } = await gql(yoga, ME, { 'x-api-key': repo.rawKeys.adminByAdmin });
    expect(body.errors).toBeUndefined();
    expect(body.data.me.memberships).toEqual([
      { role: 'ADMIN', tenant: { id: T.acme, slug: 'acme', name: 'Acme' } },
    ]);
    expect(JSON.stringify(body)).not.toContain('globex');
  });

  it("REQ-SEC-001 an API key session resolves no tenant but the key's own", async () => {
    const repo = new FakeRepo();
    const auth = createAuthenticator({
      verifier,
      repo,
      clock,
      userinfo: new FakeUserinfo(),
      profiles: repo,
      mfaPolicy: repo,
    });
    const session = await auth.authenticate(
      new Headers({ 'x-api-key': repo.rawKeys.adminByAdmin }),
    );
    expect(await session.identity.getTenants([T.acme, T.globex])).toEqual([
      { id: T.acme, slug: 'acme', name: 'Acme' },
      null,
    ]);
    expect((await session.identity.membershipsOfUser(U.ada)).map((m) => m.tenantId)).toEqual([
      T.acme,
    ]);
  });

  it('REQ-SEC-005 REQ-CON-008 no raw key reaches the log', async () => {
    const { yoga, repo, logger } = testServer();
    await gql(yoga, PARTNERS, { 'x-api-key': repo.rawKeys.adminByAdmin });
    await gql(yoga, PARTNERS, { 'x-api-key': repo.rawKeys.revoked });
    const logged = JSON.stringify(logger.lines);
    for (const raw of Object.values(repo.rawKeys)) expect(logged).not.toContain(raw);
  });
});

describe('AC9 REQ-API-004 errors through the server', () => {
  it('REQ-API-004 a resolver SpurError NOT_FOUND yields extensions.code NOT_FOUND', async () => {
    const { yoga } = testServer();
    const { body } = await gql(
      yoga,
      'mutation { deletePartner(id: "01940000-0000-7000-8000-0000000000ff") { errors { code } } }',
      { ...(await bearer()), 'x-spur-tenant': 'acme' },
    );
    expect(codes(body)).toEqual(['NOT_FOUND']);
  });

  it('REQ-API-004 an unexpected Error yields INTERNAL with a generic message and no stack', async () => {
    const { yoga, repo } = testServer();
    repo.usersByIds = async () => {
      throw new Error('relation "app_user" leaked at /srv/app.ts:12');
    };
    const { body } = await gql(yoga, '{ auditEvents { edges { node { actor { id } } } } }', {
      ...(await bearer()),
      'x-spur-tenant': 'acme',
    });
    expect(codes(body)).toContain('INTERNAL');
    expect(JSON.stringify(body)).not.toMatch(/leaked|app\.ts|stack/);
    expect(body.errors[0].message).toBe('Internal error');
  });

  it('REQ-API-004 mutation input validation still returns UserError', async () => {
    const { yoga } = testServer();
    const { body } = await gql(
      yoga,
      'mutation { upsertPartner(input: { code: "", name: "X" }) { errors { field code message } } }',
      { ...(await bearer()), 'x-spur-tenant': 'acme' },
    );
    expect(body.errors).toBeUndefined();
    expect(body.data.upsertPartner.errors).toEqual([
      { field: ['input', 'code'], code: 'CONFIG_INVALID', message: 'Must not be empty' },
    ]);
  });
});

describe('REQ-CON-008 one structured log line per operation', () => {
  it('REQ-CON-008 logs tenant, operation name, duration and error code only', async () => {
    const { yoga, logger } = testServer();
    const token = await sign();
    await gql(
      yoga,
      'query Partners($first: Int) { partners(first: $first) { edges { node { id } } } }',
      {
        authorization: `Bearer ${token}`,
        'x-spur-tenant': 'acme',
      },
      { first: 7 },
    );
    expect(logger.lines).toEqual([
      {
        message: 'graphql operation',
        data: { tenantId: T.acme, operationName: 'Partners', durationMs: 0, errorCode: null },
      },
    ]);
    expect(JSON.stringify(logger.lines)).not.toContain(token);
  });
});
