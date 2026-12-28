import { randomBytes, randomUUID } from 'node:crypto';
import { MemoryBlobStore, OidcTokenVerifier, OidcUserinfoClient } from '@spur/adapters-local';
import {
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
import { apiKey } from '@spur/db/schema';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createAuthenticator } from '../src/auth.ts';
import { createApiServer } from '../src/server.ts';
import { databaseMfaPolicy } from '../src/sources/tenant-settings.ts';
import { captureLogger, gql } from './fakes.ts';

const env = inject('env');
const T = SEED_IDS.tenants;
const U = SEED_IDS.users;
const clock = { now: () => new Date() };

let owner: DbClient;
let app: DbClient;
const logger = captureLogger();
let yoga: ReturnType<typeof createApiServer>;
const keys = { viewer: randomUUID(), admin: randomUUID(), revoked: randomUUID() };
const raw = {
  viewer: generateApiKeyFor(keys.viewer),
  admin: generateApiKeyFor(keys.admin),
  revoked: generateApiKeyFor(keys.revoked),
};

beforeAll(async () => {
  const database = `spur_api_${randomBytes(6).toString('hex')}`;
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
  await withTenant(owner.db, T.acme, (tx) =>
    tx.insert(apiKey).values([
      {
        id: keys.viewer,
        tenantId: T.acme,
        name: 'ci viewer',
        keyHash: hashApiKey(raw.viewer),
        scopes: ['viewer'],
        createdBy: U.admin,
      },
      {
        id: keys.admin,
        tenantId: T.acme,
        name: 'ci admin',
        keyHash: hashApiKey(raw.admin),
        scopes: ['admin'],
        createdBy: U.admin,
      },
      {
        id: keys.revoked,
        tenantId: T.acme,
        name: 'old',
        keyHash: hashApiKey(raw.revoked),
        scopes: ['admin'],
        createdBy: U.admin,
        revokedAt: new Date('2026-01-01T00:00:00Z'),
      },
    ]),
  );
  app = createDbClient({ ...base, database, user: 'spur_app', password: env.pg.appPassword });
  const repo = createIdentityRepository(app.db);
  const verifier = new OidcTokenVerifier({
    issuer: `${env.oidc}/spur-local`,
    audience: 'spur-api',
  });
  yoga = createApiServer({
    authenticator: createAuthenticator({
      verifier,
      repo,
      clock,
      userinfo: new OidcUserinfoClient({ issuer: `${env.oidc}/spur-local` }),
      profiles: createMembersRepository(app.db),
      mfaPolicy: databaseMfaPolicy(app.db),
    }),
    clock,
    production: false,
    blobs: new MemoryBlobStore({ clock }),
    logger,
    ready: async () => {
      await repo.ping();
      return true;
    },
  });
});
afterAll(async () => {
  await app?.close();
  await owner?.close();
});

/** An access token from the mock-oauth2-server container for one of its users. */
async function tokenFor(username: string): Promise<string> {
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
  return ((await response.json()) as { access_token: string }).access_token;
}

const ME = '{ me { user { email } memberships { role tenant { slug } } } }';
const PARTNERS = '{ partners { edges { node { id } } } }';
const codes = (body: { errors?: { extensions: { code: string } }[] }) =>
  body.errors?.map((e) => e.extensions.code);

describe('AC1 AC14 OIDC with the mock-oauth2-server container', () => {
  it('REQ-SEC-002 a token from the local issuer is accepted', async () => {
    const { body } = await gql(yoga, ME, {
      authorization: `Bearer ${await tokenFor('admin@spur.local')}`,
    });
    expect(body.errors).toBeUndefined();
    expect(body.data.me).toEqual({
      user: { email: 'admin@spur.local' },
      memberships: [{ role: 'ADMIN', tenant: { slug: 'acme' } }],
    });
  });

  it('Q-070 me lists every membership across tenants', async () => {
    const { body } = await gql(yoga, ME, {
      authorization: `Bearer ${await tokenFor('viewer@spur.local')}`,
    });
    expect(body.data.me.memberships).toEqual([
      { role: 'VIEWER', tenant: { slug: 'acme' } },
      { role: 'VIEWER', tenant: { slug: 'globex' } },
    ]);
  });

  it('Q-070 a first sign-in creates exactly one app_user row, a repeat creates none', async () => {
    const count = async () =>
      (await owner.db.execute(sql`SELECT count(*)::int AS n FROM app_user`)).rows[0]?.n;
    const before = await count();
    // A subject the mock server does not map gets its own `sub`, unknown to the seed.
    const token = await tokenFor('newcomer@spur.local');
    await gql(yoga, ME, { authorization: `Bearer ${token}` });
    expect(await count()).toBe((before as number) + 1);
    const { body } = await gql(yoga, ME, { authorization: `Bearer ${token}` });
    expect(await count()).toBe((before as number) + 1);
    expect(body.data.me.memberships).toEqual([]);
  });

  it('REQ-SEC-001 a tenant the user does not belong to is FORBIDDEN', async () => {
    const headers = {
      authorization: `Bearer ${await tokenFor('developer@spur.local')}`,
      'x-spur-tenant': 'globex',
    };
    expect(codes((await gql(yoga, ME, headers)).body)).toEqual(['FORBIDDEN']);
  });
});

describe('AC2 AC5 REQ-SEC-005 API keys against Postgres', () => {
  it('REQ-SEC-005 a valid key authenticates and sets last_used_at', async () => {
    const { body } = await gql(yoga, PARTNERS, { 'x-api-key': raw.admin });
    expect(body.errors).toBeUndefined();
    const { rows } = await withTenant(owner.db, T.acme, (tx) =>
      tx.execute(sql`SELECT last_used_at FROM api_key WHERE id = ${keys.admin}::uuid`),
    );
    expect(rows[0]?.last_used_at).not.toBeNull();
  });

  it.each([
    ['revoked', () => raw.revoked],
    ['unknown', () => generateApiKeyFor(randomUUID())],
  ])('REQ-SEC-005 a %s key gets UNAUTHENTICATED', async (_, key) => {
    expect(codes((await gql(yoga, PARTNERS, { authorization: `Bearer ${key()}` })).body)).toEqual([
      'UNAUTHENTICATED',
    ]);
  });

  it('Q-071 a viewer-scoped key of an admin cannot change state', async () => {
    const mutation =
      'mutation { upsertPartner(input: { code: "K", name: "K" }) { errors { code } } }';
    expect(codes((await gql(yoga, mutation, { 'x-api-key': raw.viewer })).body)).toEqual([
      'FORBIDDEN',
    ]);
  });

  it('REQ-SEC-005 no raw key appears in the database or the logs', async () => {
    const { rows } = await withTenant(owner.db, T.acme, (tx) =>
      tx.execute(sql`SELECT row_to_json(k)::text AS r FROM api_key k`),
    );
    const stored = rows.map((r) => String(r.r)).join('\n');
    const logged = JSON.stringify(logger.lines);
    for (const key of Object.values(raw)) {
      expect(stored).not.toContain(key);
      expect(logged).not.toContain(key);
    }
  });
});

describe('AC12 readiness against Postgres', () => {
  it('REQ-API-010 GET /readyz returns 200 with Postgres up', async () => {
    expect((await yoga.fetch('http://api/readyz')).status).toBe(200);
  });
});
