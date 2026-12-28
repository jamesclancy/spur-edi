import { randomBytes, randomUUID } from 'node:crypto';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  MemorySearchIndex,
  OidcTokenVerifier,
  OidcUserinfoClient,
} from '@spur/adapters-local';
import {
  createAuditRepository,
  createDbClient,
  createIdentityRepository,
  createMembersRepository,
  type DbClient,
  generateApiKeyFor,
  hashApiKey,
  migrateUp,
  SEED_IDS,
  seed,
  withTenant,
} from '@spur/db';
import { apiKey, tenant } from '@spur/db/schema';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dbAuditWriter } from '../src/audit.ts';
import { createAuthenticator } from '../src/auth.ts';
import { createApiServer } from '../src/server.ts';
import { realSources } from '../src/sources/index.ts';
import { databaseMfaPolicy, setTenantMfaRequired } from '../src/sources/tenant-settings.ts';
import { captureLogger, channelDeps, gql } from './fakes.ts';

// CR-041 against Testcontainers Postgres (as spur_app under RLS) and mock-oauth2-server tokens:
// `admin-mfa@spur.local` is the local admin with `amr` (test/global-setup.ts); the seeded users'
// tokens carry no `amr`. acme has one member per role; globex has the viewer only.
const env = inject('env');
const T = SEED_IDS.tenants;
const clock = { now: () => new Date() };

let owner: DbClient;
let app: DbClient;
let yoga: ReturnType<typeof createApiServer>;
const acmeKeyId = randomUUID();
const acmeKey = generateApiKeyFor(acmeKeyId);

beforeAll(async () => {
  const database = `spur_mfa_${randomBytes(6).toString('hex')}`;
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
  await withTenant(owner.db, T.acme, async (tx) => {
    await tx.insert(apiKey).values({
      id: acmeKeyId,
      tenantId: T.acme,
      name: 'acme viewer',
      keyHash: hashApiKey(acmeKey),
      scopes: ['viewer'],
      createdBy: SEED_IDS.users.admin,
    });
  });
  app = createDbClient({ ...base, database, user: 'spur_app', password: env.pg.appPassword });
  yoga = createApiServer({
    authenticator: createAuthenticator({
      verifier: new OidcTokenVerifier({ issuer: `${env.oidc}/spur-local`, audience: 'spur-api' }),
      repo: createIdentityRepository(app.db),
      clock,
      userinfo: new OidcUserinfoClient({ issuer: `${env.oidc}/spur-local` }),
      profiles: createMembersRepository(app.db),
      mfaPolicy: databaseMfaPolicy(app.db),
    }),
    clock,
    production: false,
    blobs: new MemoryBlobStore({ clock }),
    auditWriter: dbAuditWriter(createAuditRepository(app.db)),
    sources: realSources({
      ...channelDeps(),
      db: app.db,
      tracking: createMemoryTrackingStore({ clock }),
      blobs: new MemoryBlobStore({ clock }),
      search: new MemorySearchIndex(),
      snapshots: new MemoryConfigSnapshots(),
      clock,
    }),
    logger: captureLogger(),
    ready: async () => true,
  });
});
afterAll(async () => {
  await app?.close();
  await owner?.close();
});

const tokens = new Map<string, string>();
async function tokenFor(username: string): Promise<string> {
  const cached = tokens.get(username);
  if (cached) return cached;
  const response = await fetch(`${env.oidc}/spur-local/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      username,
      password: 'any',
      client_id: 'spur-web',
      client_secret: 'any',
      scope: 'openid',
    }),
  });
  const token = ((await response.json()) as { access_token: string }).access_token;
  tokens.set(username, token);
  return token;
}

const as = async (username: string, tenantSlug?: string) => ({
  authorization: `Bearer ${await tokenFor(username)}`,
  ...(tenantSlug === undefined ? {} : { 'x-spur-tenant': tenantSlug }),
});

const SET = `mutation ($required: Boolean!) {
  setTenantMfaRequired(required: $required) {
    tenant { slug mfaRequired }
    errors { field code message }
  }
}`;
const PARTNERS = '{ partners(first: 1) { edges { node { id } } } }';
const MINE = '{ me { memberships { tenant { slug mfaRequired } } } }';
const AUDIT = `{ auditEvents(filter: { action: "setTenantMfaRequired" }) {
  edges { node { actor { id } entityType entityId before after } }
} }`;

const settingsOf = async (id: string) =>
  withTenant(owner.db, id, async (tx) => {
    const [row] = await tx
      .select({ settings: tenant.settings })
      .from(tenant)
      .where(eq(tenant.id, id));
    return row?.settings;
  });

describe('CR-041 tenant MFA policy over Postgres and the identity twin', () => {
  it('WP-711 AC5 Tenant.mfaRequired reads false for tenants with no setting', async () => {
    const { body } = await gql(yoga, MINE, await as('viewer@spur.local'));
    expect(body.errors).toBeUndefined();
    expect(body.data.me.memberships).toEqual([
      { tenant: { slug: 'acme', mfaRequired: false } },
      { tenant: { slug: 'globex', mfaRequired: false } },
    ]);
  });

  it('WP-711 AC4 section 15 non-admin roles get FORBIDDEN from the mutation', async () => {
    for (const user of ['developer', 'operator', 'viewer']) {
      const { body } = await gql(yoga, SET, await as(`${user}@spur.local`, 'acme'), {
        required: false,
      });
      expect(body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    }
    expect(await settingsOf(T.acme)).toEqual({});
  });

  it('WP-711 AC3 an admin whose token lacks MFA is refused with a UserError and nothing changes', async () => {
    const { body } = await gql(yoga, SET, await as('admin@spur.local', 'acme'), {
      required: true,
    });
    expect(body.errors).toBeUndefined();
    expect(body.data.setTenantMfaRequired.tenant).toBeNull();
    expect(body.data.setTenantMfaRequired.errors).toMatchObject([
      { field: ['required'], code: 'MFA_REQUIRED' },
    ]);
    expect(await settingsOf(T.acme)).toEqual({});
  });

  it('WP-711 AC3 REQ-SEC-008 an admin with MFA turns it on, and the audit event has before and after', async () => {
    const headers = await as('admin-mfa@spur.local', 'acme');
    const { body } = await gql(yoga, SET, headers, { required: true });
    expect(body.data.setTenantMfaRequired).toEqual({
      tenant: { slug: 'acme', mfaRequired: true },
      errors: [],
    });
    expect(await settingsOf(T.acme)).toEqual({ mfaRequired: true });
    const audit = await gql(yoga, AUDIT, headers);
    expect(audit.body.data.auditEvents.edges.map((e: { node: unknown }) => e.node)).toEqual([
      {
        actor: { id: SEED_IDS.users.admin },
        entityType: 'tenant',
        entityId: T.acme,
        before: { mfaRequired: false },
        after: { mfaRequired: true },
      },
    ]);
  });

  it('WP-711 AC1 a token without amr is refused for acme with FORBIDDEN and reason MFA_REQUIRED', async () => {
    for (const user of ['admin', 'developer', 'operator', 'viewer']) {
      const { status, body } = await gql(yoga, PARTNERS, await as(`${user}@spur.local`, 'acme'));
      expect(status).toBe(403);
      expect(body.errors?.[0]?.extensions).toMatchObject({
        code: 'FORBIDDEN',
        reason: 'MFA_REQUIRED',
      });
      expect(body.data ?? null).toBeNull();
    }
  });

  it('WP-711 AC1 AC8 REQ-SEC-001 the same user without MFA still reaches globex', async () => {
    const { status, body } = await gql(yoga, PARTNERS, await as('viewer@spur.local', 'globex'));
    expect(status).toBe(200);
    expect(body.errors).toBeUndefined();
    expect(body.data.partners.edges).toHaveLength(1);
    expect(await settingsOf(T.globex)).toEqual({});
    const mine = await gql(yoga, MINE, await as('viewer@spur.local'));
    expect(mine.body.data.me.memberships).toEqual([
      { tenant: { slug: 'acme', mfaRequired: true } },
      { tenant: { slug: 'globex', mfaRequired: false } },
    ]);
  });

  it('WP-711 AC2 a token with amr passes, and an API key passes regardless', async () => {
    const withMfa = await gql(yoga, PARTNERS, await as('admin-mfa@spur.local', 'acme'));
    expect(withMfa.body.errors).toBeUndefined();
    expect(withMfa.body.data.partners.edges).toHaveLength(1);
    const key = await gql(yoga, PARTNERS, { 'x-api-key': acmeKey });
    expect(key.status).toBe(200);
    expect(key.body.errors).toBeUndefined();
  });

  it('WP-711 CR-041 an alert rules change keeps the MFA setting', async () => {
    const { body } = await gql(
      yoga,
      'mutation { setAlertRules(rules: []) { errors { message } } }',
      await as('admin-mfa@spur.local', 'acme'),
    );
    expect(body.data.setAlertRules.errors).toEqual([]);
    expect(await settingsOf(T.acme)).toEqual({ mfaRequired: true });
  });

  it('WP-711 AC3 an admin with MFA turns it off, which removes the setting', async () => {
    const { body } = await gql(yoga, SET, await as('admin-mfa@spur.local', 'acme'), {
      required: false,
    });
    expect(body.data.setTenantMfaRequired.tenant).toEqual({ slug: 'acme', mfaRequired: false });
    expect(await settingsOf(T.acme)).toEqual({});
    const viewer = await gql(yoga, PARTNERS, await as('viewer@spur.local', 'acme'));
    expect(viewer.body.errors).toBeUndefined();
  });

  it('WP-711 CR-041 an alert rules write that waits on the row lock keeps a concurrent mfaRequired change', async () => {
    expect(await settingsOf(T.acme)).toEqual({});
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    // The MFA write holds the tenant row, uncommitted, until the gate opens.
    const mfa = setTenantMfaRequired(app.db, T.acme, true, async () => {
      entered();
      await gate;
    });
    await inside;
    const rules = gql(
      yoga,
      'mutation { setAlertRules(rules: []) { errors { message } } }',
      await as('admin-mfa@spur.local', 'acme'),
    );
    // Without the lock the rules write reads the settings before the MFA write commits, and its
    // update, once the row is free, puts back settings without mfaRequired.
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await mfa;
    expect((await rules).body.data.setAlertRules.errors).toEqual([]);
    expect(await settingsOf(T.acme)).toEqual({ mfaRequired: true });
    await setTenantMfaRequired(app.db, T.acme, false, async () => {});
  });
});
