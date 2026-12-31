import { randomBytes } from 'node:crypto';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  MemoryIdentityProviderAdmin,
  MemoryMailer,
  MemorySearchIndex,
} from '@spur/adapters-local';
import {
  createAuditRepository,
  createDbClient,
  createIdentityProvidersRepository,
  createIdentityRepository,
  createMembersRepository,
  type DbClient,
  migrateUp,
  SEED_IDS,
  SEED_USERS,
  seed,
  withTenant,
} from '@spur/db';
import { membership } from '@spur/db/schema';
import { identityProviderName } from '@spur/graphql';
import type { IdentityProviderAdmin } from '@spur/ports';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dbAuditWriter } from '../src/audit.ts';
import { createAuthenticator } from '../src/auth.ts';
import { reconcileTenantProviders } from '../src/provider-reconcile.ts';
import { createApiServer } from '../src/server.ts';
import { databaseIdentityProvidersSource } from '../src/sources/identity-providers.ts';
import { realSources } from '../src/sources/index.ts';
import { databaseMfaPolicy } from '../src/sources/tenant-settings.ts';
import { captureLogger, channelDeps, FakeUserinfo, gql, NOW, sign, verifier } from './fakes.ts';

// WP-809 (CR-091, REQ-SEC-016) end to end: tokens from the test issuer, Testcontainers Postgres as
// spur_app under RLS, the memory identity service and an injected TXT resolver.
const env = inject('env');
const T = SEED_IDS.tenants;
const ADMIN_SUB = SEED_USERS[0]?.oidcSubject as string;
const VIEWER_SUB = SEED_USERS[3]?.oidcSubject as string;
const SECRET = `oidc-secret-${randomBytes(8).toString('hex')}`;
const clock = { now: () => NOW };
const logger = captureLogger();
const service = new MemoryIdentityProviderAdmin();
const mailer = new MemoryMailer();
/** TXT records the resolver answers, by name; any other name has none. */
const dns = new Map<string, string[][]>();

let owner: DbClient;
let app: DbClient;
let yoga: ReturnType<typeof createApiServer>;

beforeAll(async () => {
  const database = `spur_idp_${randomBytes(6).toString('hex')}`;
  const base = { host: env.pg.host, port: env.pg.port };
  const admin = new pg.Client({
    ...base,
    database: 'postgres',
    user: 'postgres',
    password: env.pg.superuserPassword,
  });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database} OWNER spur_owner`);
  await admin.end();
  owner = createDbClient({ ...base, database, user: 'spur_owner', password: env.pg.ownerPassword });
  const migrator = await owner.pool.connect();
  await migrateUp(migrator);
  migrator.release();
  await seed(owner.db);
  await withTenant(owner.db, T.globex, (tx) =>
    tx
      .insert(membership)
      .values({ tenantId: T.globex, userId: SEED_IDS.users.admin, role: 'admin' }),
  );
  app = createDbClient({ ...base, database, user: 'spur_app', password: env.pg.appPassword });
  const clockTracking = createMemoryTrackingStore({ clock });
  yoga = createApiServer({
    authenticator: createAuthenticator({
      verifier,
      repo: createIdentityRepository(app.db),
      clock,
      userinfo: new FakeUserinfo(),
      profiles: createMembersRepository(app.db),
      mfaPolicy: databaseMfaPolicy(app.db),
      providerForDomain: (domain) =>
        createIdentityProvidersRepository(app.db).providerForDomain(domain),
    }),
    clock,
    production: false,
    blobs: new MemoryBlobStore({ clock }),
    auditWriter: dbAuditWriter(createAuditRepository(app.db)),
    sources: realSources({
      ...channelDeps(),
      mailer,
      db: app.db,
      tracking: clockTracking,
      blobs: new MemoryBlobStore({ clock }),
      search: new MemorySearchIndex(),
      snapshots: new MemoryConfigSnapshots(),
      clock,
      identityProviders: service,
      resolveTxt: async (name) => {
        const records = dns.get(name);
        if (records === undefined)
          throw Object.assign(new Error('queryTxt ENOTFOUND'), { code: 'ENOTFOUND' });
        return records;
      },
    }),
    logger,
    ready: async () => true,
  });
});
afterAll(async () => {
  await app?.close();
  await owner?.close();
});

const as = async (sub: string, tenant: string) => ({
  authorization: `Bearer ${await sign({ sub, exp: Math.floor(NOW.getTime() / 1000) + 3600 })}`,
  'x-spur-tenant': tenant,
});
const admin = (tenant = 'acme') => as(ADMIN_SUB, tenant);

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
const REMOVE = 'mutation { removeTenantIdentityProvider { provider { type } errors { code } } }';
const READ = '{ tenantIdentityProvider { type enabled domains { domain verified } } }';
const OPTIONS = 'query ($email: String!) { signInOptions(email: $email) }';
const OIDC = {
  type: 'OIDC',
  url: 'https://login.acme.example',
  clientId: 'spur',
  clientSecret: SECRET,
};

const run = async (query: string, variables: Record<string, unknown>, tenant = 'acme') =>
  (await gql(yoga, query, await admin(tenant), variables)).body;
const ask = async (email: string) => (await gql(yoga, OPTIONS, {}, { email })).body;

/** Every row of every table and the audit, as text, read by the owner. */
const everything = async () => {
  const rows: unknown[] = [];
  for (const tenantId of [T.acme, T.globex]) {
    await withTenant(owner.db, tenantId, async (tx) => {
      for (const table of [
        'tenant_identity_provider',
        'tenant_email_domain',
        'audit_event',
        'tenant',
      ]) {
        rows.push((await tx.execute(sql.raw(`SELECT * FROM ${table}`))).rows);
      }
    });
  }
  return JSON.stringify(rows);
};

describe('WP-809 tenant identity providers over Postgres and the port', () => {
  it('WP-809 AC1 REQ-SEC-003 an OIDC provider is created through the port; the secret is nowhere else', async () => {
    const body = await run(SET, { input: OIDC });
    expect(body.data.setTenantIdentityProvider).toEqual({
      provider: { type: 'OIDC', enabled: false, domains: [] },
      errors: [],
    });
    const name = identityProviderName(T.acme);
    expect(service.snapshot().providers[name]).toEqual({
      type: 'oidc',
      details: { issuer: OIDC.url, clientId: 'spur', scopes: 'openid email profile' },
    });
    const stored = await everything();
    expect(stored).toContain('setTenantIdentityProvider');
    expect(stored).toContain(name);
    expect(stored).not.toContain(SECRET);
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(JSON.stringify(logger.lines)).not.toContain(SECRET);
  });

  it('WP-809 AC2 an http issuer is refused with a UserError and nothing changes', async () => {
    const body = await run(SET, {
      input: {
        ...OIDC,
        type: 'SAML',
        url: 'http://idp.example',
        clientId: null,
        clientSecret: null,
      },
    });
    expect(body.data.setTenantIdentityProvider.errors[0]).toMatchObject({
      field: ['input', 'url'],
    });
    expect((await run(READ, {})).data.tenantIdentityProvider.type).toBe('OIDC');
  });

  it('WP-809 AC3 AC4 a domain verifies only with the TXT value; discovery needs it verified and enabled', async () => {
    const claimed = await run(CLAIM, { domain: 'Acme.Example' });
    const [record] = claimed.data.claimEmailDomain.provider.domains;
    expect(record).toMatchObject({
      domain: 'acme.example',
      verified: false,
      txtRecordName: '_spur-verify.acme.example',
    });
    // No record, then a wrong value: not verified.
    const none = await run(VERIFY, { domain: 'acme.example' });
    expect(none.data.verifyEmailDomain.errors[0]).toMatchObject({
      field: ['domain'],
      code: 'NOT_FOUND',
    });
    dns.set(record.txtRecordName, [['spur-verify=wrong']]);
    expect(
      (await run(VERIFY, { domain: 'acme.example' })).data.verifyEmailDomain.errors,
    ).toHaveLength(1);
    expect((await ask('ann@acme.example')).data.signInOptions).toBeNull();
    // The value split into character strings, beside another record, verifies.
    const value: string = record.txtRecordValue;
    dns.set(record.txtRecordName, [['v=spf1 -all'], [value.slice(0, 20), value.slice(20)]]);
    const verified = await run(VERIFY, { domain: 'acme.example' });
    expect(verified.data.verifyEmailDomain.provider.domains[0].verified).toBe(true);
    expect((await ask('ann@acme.example')).data.signInOptions).toBeNull();
    await run(ENABLE, { enabled: true });
    expect(service.snapshot().enabled).toEqual([identityProviderName(T.acme)]);
    expect(await ask('Ann@ACME.example')).toEqual({
      data: { signInOptions: identityProviderName(T.acme) },
    });
    for (const other of ['ann@globex.example', 'nonsense', '']) {
      expect(await ask(other)).toEqual({ data: { signInOptions: null } });
    }
    // Tenant B's claim of A's verified domain stands, but B cannot verify it.
    await run(SET, { input: { type: 'SAML', url: 'https://idp.globex.example/m' } }, 'globex');
    const bClaim = await run(CLAIM, { domain: 'acme.example' }, 'globex');
    const bRecord = bClaim.data.claimEmailDomain.provider.domains[0];
    expect(bRecord.verified).toBe(false);
    dns.set(bRecord.txtRecordName, [[value], [bRecord.txtRecordValue]]);
    const taken = await run(VERIFY, { domain: 'acme.example' }, 'globex');
    expect(taken.data.verifyEmailDomain.errors[0]).toMatchObject({ code: 'CONFLICT' });
    // An unverified claim by A does not block B.
    await run(CLAIM, { domain: 'shared.example' });
    await run(CLAIM, { domain: 'shared.example' }, 'globex');
    const bShared = (await run(READ, {}, 'globex')).data.tenantIdentityProvider.domains;
    expect(bShared).toContainEqual({ domain: 'shared.example', verified: false });
  });

  it('WP-809 AC5 REQ-SEC-001 a viewer is refused and tenants see only their own provider', async () => {
    const viewer = await as(VIEWER_SUB, 'acme');
    for (const [q, v] of [
      [READ, {}],
      [SET, { input: OIDC }],
      [ENABLE, { enabled: false }],
      [REMOVE, {}],
      [CLAIM, { domain: 'x.example' }],
      [VERIFY, { domain: 'x.example' }],
    ] as const) {
      const { body } = await gql(yoga, q, viewer, v);
      expect(body.errors?.[0]?.extensions.code).toBe('FORBIDDEN');
    }
    const globex = (await run(READ, {}, 'globex')).data.tenantIdentityProvider;
    expect(globex.type).toBe('SAML');
    expect(globex.domains.map((d: { domain: string }) => d.domain)).not.toContain('Acme');
  });

  it('WP-810 AC1 AC2 REQ-SEC-016 a user of acme provider is bound to acme, and globex cannot invite them', async () => {
    // acme.example is acme's verified domain and its provider is on (the AC3 AC4 test above).
    const sso = async (tenant?: string) => ({
      authorization: `Bearer ${await sign({
        sub: 'sub-sso-ann',
        email: 'ann@acme.example',
        spur_idp: identityProviderName(T.acme),
        exp: Math.floor(NOW.getTime() / 1000) + 3600,
      })}`,
      ...(tenant === undefined ? {} : { 'x-spur-tenant': tenant }),
    });
    const ME = '{ me { user { email } memberships { tenant { slug } } } }';
    const first = (await gql(yoga, ME, await sso())).body.data.me;
    expect(first).toEqual({ user: { email: 'ann@acme.example' }, memberships: [] });
    // Globex's admin: the email's domain is acme's, so no match at once, only an invitation.
    const INVITE = `mutation ($email: String!) {
      inviteUser(email: $email, role: VIEWER) { invitation { id } membership { role } errors { code } }
    }`;
    mailer.clear();
    const fromGlobex = await run(INVITE, { email: 'ann@acme.example' }, 'globex');
    expect(fromGlobex.data.inviteUser.membership).toBeNull();
    expect(fromGlobex.data.inviteUser.invitation).not.toBeNull();
    const token = /\/invite\/([A-Za-z0-9_-]{43})/.exec(mailer.sent.at(-1)?.text ?? '')?.[1];
    const ACCEPT =
      'mutation ($token: String!) { acceptInvitation(token: $token) { errors { code } } }';
    const refused = await gql(yoga, ACCEPT, await sso(), { token });
    expect(refused.body.errors?.[0]?.extensions.code).toBe('NOT_FOUND');
    // Acme's admin matches the same user at once; the user then sees acme only.
    const fromAcme = await run(INVITE, { email: 'ann@acme.example' });
    expect(fromAcme.data.inviteUser.membership).toEqual({ role: 'VIEWER' });
    const me = (await gql(yoga, ME, await sso())).body.data.me;
    expect(me.memberships).toEqual([{ tenant: { slug: 'acme' } }]);
    const globex = await gql(yoga, READ, await sso('globex'));
    expect(globex.body.errors?.[0]?.extensions.code).toBe('FORBIDDEN');
  });

  it('WP-809 REQ-SEC-016 removing the provider takes it off the service and ends discovery', async () => {
    expect((await run(REMOVE, {})).data.removeTenantIdentityProvider).toEqual({
      provider: null,
      errors: [],
    });
    expect(service.snapshot().providers[identityProviderName(T.acme)]).toBeUndefined();
    expect((await ask('ann@acme.example')).data.signInOptions).toBeNull();
    expect((await run(READ, {})).data.tenantIdentityProvider).toBeNull();
    expect((await run(REMOVE, {})).data.removeTenantIdentityProvider.errors[0].code).toBe(
      'NOT_FOUND',
    );
  });
});

describe('WP-810 Q-1067c the shared app-client list', () => {
  it('WP-810 Q-1067c REQ-SEC-016 two tenants enabling at once keep both providers on the client', async () => {
    // A service whose list update is a slow read-modify-write, as Cognito's is (WP-809 note 1).
    let offered: string[] = [];
    const slow: IdentityProviderAdmin = {
      upsert: async () => {},
      remove: async () => {},
      setEnabled: async (name, enabled) => {
        const read = [...offered];
        await new Promise((r) => setTimeout(r, 100));
        offered = enabled
          ? [...read.filter((p) => p !== name), name]
          : read.filter((p) => p !== name);
      },
    };
    const deps = {
      db: app.db,
      repo: createIdentityProvidersRepository(app.db),
      admin: slow,
      resolveTxt: async () => [],
      clock,
    };
    const noAudit = async () => {};
    const [a, b] = [T.acme, T.globex].map((t) => databaseIdentityProvidersSource(deps, t));
    for (const source of [a, b]) {
      await source?.set(
        { type: 'saml', url: 'https://idp.example/m', clientId: null, clientSecret: null },
        noAudit,
      );
    }
    await Promise.all([a?.setEnabled(true, noAudit), b?.setEnabled(true, noAudit)]);
    expect(offered.sort()).toEqual(
      [identityProviderName(T.acme), identityProviderName(T.globex)].sort(),
    );
  });
});

describe('WP-810b the reconcile after an auth-stack deploy', () => {
  const noAudit = async () => {};
  const SAML = {
    type: 'saml' as const,
    url: 'https://idp.example/m',
    clientId: null,
    clientSecret: null,
  };
  const TEMPLATE = ['COGNITO', 'Google'];
  const sourcesOn = (admin: IdentityProviderAdmin) => {
    const deps = {
      db: app.db,
      repo: createIdentityProvidersRepository(app.db),
      admin,
      resolveTxt: async () => [],
      clock,
    };
    return [T.acme, T.globex].map((t) => databaseIdentityProvidersSource(deps, t)) as [
      ReturnType<typeof databaseIdentityProvidersSource>,
      ReturnType<typeof databaseIdentityProvidersSource>,
    ];
  };

  it('WP-810b AC1 AC2 REQ-SEC-016 a reset client list gets every enabled tenant provider back, no disabled one', async () => {
    const memory = new MemoryIdentityProviderAdmin();
    const [acme, globex] = sourcesOn(memory);
    await acme.set(SAML, noAudit);
    await globex.set(SAML, noAudit);
    await acme.setEnabled(true, noAudit);
    await globex.setEnabled(false, noAudit);
    // CloudFormation writes the template's list back onto the console client.
    memory.resetClientProviders(TEMPLATE);
    const deps = { db: app.db, admin: memory, logger: captureLogger(), clock };
    expect(await reconcileTenantProviders(deps)).toEqual({ checked: 2, failed: 0 });
    const restored = memory.snapshot().enabled;
    expect(restored).toEqual([...TEMPLATE, identityProviderName(T.acme)].sort());
    expect(await reconcileTenantProviders(deps)).toEqual({ checked: 2, failed: 0 });
    expect(memory.snapshot().enabled).toEqual(restored);
  });

  it("WP-810b AC3 the reconcile waits for a tenant's toggle under the same lock; the client matches the rows", async () => {
    // A slow read-modify-write of the client list, as Cognito's is (WP-809 note 1).
    let offered: string[] = [];
    const slow: IdentityProviderAdmin = {
      upsert: async () => {},
      remove: async () => {},
      setEnabled: async (name, enabled) => {
        const read = [...offered];
        await new Promise((r) => setTimeout(r, 150));
        offered = enabled
          ? [...read.filter((p) => p !== name), name]
          : read.filter((p) => p !== name);
      },
    };
    const [acme, globex] = sourcesOn(slow);
    await acme.set(SAML, noAudit);
    await globex.set(SAML, noAudit);
    await acme.setEnabled(true, noAudit);
    await globex.setEnabled(false, noAudit);
    // The toggle starts first and holds the lock while its port call runs; the reconcile starts
    // during it. Without the lock it would read acme as enabled and put it back afterwards.
    const toggle = acme.setEnabled(false, noAudit);
    await new Promise((r) => setTimeout(r, 40));
    const reconcile = reconcileTenantProviders({ db: app.db, admin: slow, logger, clock });
    await Promise.all([toggle, reconcile]);
    expect(offered).toEqual([]);
    const rows = await app.db.transaction((tx) =>
      tx.execute(sql`SELECT name, enabled FROM tenant_identity_providers_for_reconcile()`),
    );
    expect(rows.rows).toEqual(
      [identityProviderName(T.acme), identityProviderName(T.globex)]
        .sort()
        .map((name) => ({ name, enabled: false })),
    );
  });
});
