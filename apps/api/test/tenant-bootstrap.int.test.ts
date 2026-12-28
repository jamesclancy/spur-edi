import { randomBytes } from 'node:crypto';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  MemorySearchIndex,
  OidcTokenVerifier,
  OidcUserinfoClient,
} from '@spur/adapters-local';
import {
  type CreateTenantResult,
  createAuditRepository,
  createDbClient,
  createIdentityRepository,
  createMembersRepository,
  createTenantWithAdmin,
  type DbClient,
  migrateUp,
  SEED_IDS,
  seed,
} from '@spur/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dbAuditWriter } from '../src/audit.ts';
import { createAuthenticator } from '../src/auth.ts';
import { createApiServer } from '../src/server.ts';
import { realSources } from '../src/sources/index.ts';
import { databaseMfaPolicy } from '../src/sources/tenant-settings.ts';
import { captureLogger, channelDeps, gql } from './fakes.ts';

// WP-606b AC5 and AC6: a tenant made by the bootstrap (as the owner role), then used through the
// API's normal resolvers as spur_app under row-level security. The seed's local admin, already
// admin of acme, becomes the new tenant's first admin.
const env = inject('env');
const U = SEED_IDS.users;
const clock = { now: () => new Date() };
const SLUG = `boot-${randomBytes(4).toString('hex')}`;

let owner: DbClient;
let app: DbClient;
let yoga: ReturnType<typeof createApiServer>;
let made: CreateTenantResult;
const logger = captureLogger();

beforeAll(async () => {
  const database = `spur_boot_${randomBytes(6).toString('hex')}`;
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
  made = await createTenantWithAdmin(
    owner.db,
    { slug: SLUG, name: 'Bootstrapped', adminEmail: 'ADMIN@spur.local', apiKeyName: 'automation' },
    { clock },
  );
  app = createDbClient({ ...base, database, user: 'spur_app', password: env.pg.appPassword });
  const blobs = new MemoryBlobStore({ clock });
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
    blobs,
    auditWriter: dbAuditWriter(createAuditRepository(app.db)),
    sources: realSources({
      ...channelDeps(),
      db: app.db,
      tracking: createMemoryTrackingStore({ clock }),
      blobs,
      search: new MemorySearchIndex(),
      snapshots: new MemoryConfigSnapshots(),
      clock,
    }),
    logger,
    ready: async () => true,
  });
});
afterAll(async () => {
  await app?.close();
  await owner?.close();
});

async function adminToken(): Promise<string> {
  const response = await fetch(`${env.oidc}/spur-local/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      username: 'admin@spur.local',
      password: 'any',
      client_id: 'spur-web',
      client_secret: 'any',
      scope: 'openid',
    }),
  });
  return ((await response.json()) as { access_token: string }).access_token;
}

const MEMBERS = '{ members(first: 50) { edges { node { role user { id } tenant { slug } } } } }';
const PARTNERS = '{ partners(first: 200) { edges { node { id } } } }';
const KEYS = '{ apiKeys { id name scopes } }';
const keyHeaders = () => ({ 'x-api-key': String(made.apiKey) });

describe('WP-606b the bootstrapped tenant through the API', () => {
  it('REQ-SEC-005 Q-698 AC6 the returned key authenticates as admin of the new tenant', async () => {
    expect(made).toMatchObject({ created: true, adminAssigned: true });
    const { body } = await gql(yoga, MEMBERS, keyHeaders());
    expect(body.errors).toBeUndefined();
    expect(body.data.members.edges.map((e: { node: unknown }) => e.node)).toEqual([
      { role: 'ADMIN', user: { id: U.admin }, tenant: { slug: SLUG } },
    ]);
    // Users, roles and API keys are admin-only (section 15): the key may make one.
    const created = await gql(
      yoga,
      'mutation { createApiKey(name: "second", scopes: ["admin"]) { apiKey { scopes } errors { code } } }',
      keyHeaders(),
    );
    expect(created.body.errors).toBeUndefined();
    expect(created.body.data.createApiKey).toEqual({ apiKey: { scopes: ['admin'] }, errors: [] });
  });

  it('REQ-SEC-001 REQ-DB-001 AC5 the new tenant admin sees only that tenant, whatever tenant header is sent', async () => {
    for (const extra of [
      {} as Record<string, string>,
      { 'x-spur-tenant': 'acme' },
      { 'x-spur-tenant': SEED_IDS.tenants.acme },
    ]) {
      const headers = { ...keyHeaders(), ...extra };
      const partners = await gql(yoga, PARTNERS, headers);
      expect(partners.body.data.partners.edges).toEqual([]);
      const keys = await gql(yoga, KEYS, headers);
      expect(keys.body.data.apiKeys.map((k: { name: string }) => k.name).sort()).toEqual([
        'automation',
        'second',
      ]);
      const members = await gql(yoga, MEMBERS, headers);
      expect(
        new Set(
          members.body.data.members.edges.map(
            (e: { node: { tenant: { slug: string } } }) => e.node.tenant.slug,
          ),
        ),
      ).toEqual(new Set([SLUG]));
    }
  });

  it('REQ-SEC-001 AC5 the same person acting in acme sees acme only, and in the new tenant the new tenant only', async () => {
    const token = await adminToken();
    const inAcme = { authorization: `Bearer ${token}`, 'x-spur-tenant': 'acme' };
    const acmeKeys = await gql(yoga, KEYS, inAcme);
    expect(acmeKeys.body.errors).toBeUndefined();
    const acmeNames = acmeKeys.body.data.apiKeys.map((k: { name: string }) => k.name);
    expect(acmeNames).not.toContain('automation');
    expect((await gql(yoga, PARTNERS, inAcme)).body.data.partners.edges.length).toBeGreaterThan(0);

    const inNew = { authorization: `Bearer ${token}`, 'x-spur-tenant': SLUG };
    expect((await gql(yoga, PARTNERS, inNew)).body.data.partners.edges).toEqual([]);
    const me = await gql(yoga, '{ me { memberships { role tenant { slug } } } }', inNew);
    expect(me.body.data.me.memberships).toContainEqual({ role: 'ADMIN', tenant: { slug: SLUG } });
  });
});
