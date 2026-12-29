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
import { apiKey, membership } from '@spur/db/schema';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dbAuditWriter } from '../src/audit.ts';
import { createAuthenticator } from '../src/auth.ts';
import { createApiServer } from '../src/server.ts';
import { realSources } from '../src/sources/index.ts';
import { databaseMfaPolicy } from '../src/sources/tenant-settings.ts';
import { captureLogger, channelDeps, gql } from './fakes.ts';

// WP-803 (CR-087, REQ-API-013) against Testcontainers Postgres (migrations and seed, as spur_app
// under RLS) and mock-oauth2-server tokens: removal, its audit row, the last-admin refusal, and
// the removed user's next request by session and by API key (Q-071).
const env = inject('env');
const T = SEED_IDS.tenants;
const U = SEED_IDS.users;
const clock = { now: () => new Date() };

let owner: DbClient;
let app: DbClient;
let yoga: ReturnType<typeof createApiServer>;
const logger = captureLogger();
const globexAdminKeyId = randomUUID();
const globexAdminKey = generateApiKeyFor(globexAdminKeyId);
// The user the seed does not know (test/global-setup.ts); this file's own database first sees
// them here, so no other file shares their memberships.
const leaver = 'newcomer@spur.local';

beforeAll(async () => {
  const database = `spur_remove_${randomBytes(6).toString('hex')}`;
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
  // globex gets an admin (the local admin) with an admin key, for cross-tenant checks.
  await withTenant(owner.db, T.globex, async (tx) => {
    await tx.insert(membership).values({ tenantId: T.globex, userId: U.admin, role: 'admin' });
    await tx.insert(apiKey).values({
      id: globexAdminKeyId,
      tenantId: T.globex,
      name: 'globex admin',
      keyHash: hashApiKey(globexAdminKey),
      scopes: ['admin'],
      createdBy: U.admin,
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
    logger,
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

const bearer = async (username: string, tenant: string | null = 'acme') => ({
  authorization: `Bearer ${await tokenFor(username)}`,
  ...(tenant === null ? {} : { 'x-spur-tenant': tenant }),
});
const asUser = (role: 'admin' | 'developer' | 'operator' | 'viewer', tenant = 'acme') =>
  bearer(`${role}@spur.local`, tenant);
const codes = (body: { errors?: { extensions: { code: string } }[] }) =>
  body.errors?.map((e) => e.extensions.code);

const REMOVE = `mutation ($id: ID!) {
  removeMember(userId: $id) { deletedId errors { field code message } }
}`;
const COUNTERS = '{ counters { key } }';

const auditRows = (tenantId: string) =>
  withTenant(owner.db, tenantId, async (tx) => {
    const { rows } = await tx.execute(
      sql`SELECT * FROM audit_event WHERE action = 'removeMember' ORDER BY at, id`,
    );
    return rows;
  });
const memberIds = (tenantId: string) =>
  withTenant(owner.db, tenantId, async (tx) =>
    (await tx.execute(sql`SELECT user_id, role FROM membership ORDER BY user_id`)).rows.map(
      (r) => `${String(r.user_id)}:${String(r.role)}`,
    ),
  );

/** Signs the leaver in once (Q-070 creates the app_user row) and returns their user id. */
async function leaverId(): Promise<string> {
  const { body } = await gql(yoga, '{ me { user { id } } }', await bearer(leaver, null));
  return body.data.me.user.id as string;
}

describe('WP-803 AC1 AC3 REQ-API-013 Q-071 removal takes effect on the next request', () => {
  it('WP-803 AC1 AC3 REQ-API-013 REQ-API-008 Q-071 a removed admin is audited once, their session is FORBIDDEN and their key UNAUTHENTICATED', async () => {
    const id = await leaverId();
    // The leaver is a second acme admin and a globex viewer.
    await withTenant(owner.db, T.acme, (tx) =>
      tx.insert(membership).values({ tenantId: T.acme, userId: id, role: 'admin' }),
    );
    await withTenant(owner.db, T.globex, (tx) =>
      tx.insert(membership).values({ tenantId: T.globex, userId: id, role: 'viewer' }),
    );
    const session = await bearer(leaver);
    const created = await gql(
      yoga,
      'mutation { createApiKey(name: "leaver", scopes: ["developer"]) { secret errors { code } } }',
      session,
    );
    const secret = created.body.data.createApiKey.secret as string;
    const key = { 'x-api-key': secret };
    // Both work before the removal, through the same server (and authenticator) as after.
    expect((await gql(yoga, COUNTERS, session)).body.errors).toBeUndefined();
    expect((await gql(yoga, COUNTERS, key)).body.errors).toBeUndefined();

    const r = await gql(yoga, REMOVE, await asUser('admin'), { id });
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.removeMember).toEqual({ deletedId: id, errors: [] });
    expect(await memberIds(T.acme)).not.toContain(`${id}:admin`);
    const rows = await auditRows(T.acme);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entity_type: 'membership',
      entity_id: id,
      actor_id: U.admin,
      before: { userId: id, role: 'admin' },
      after: null,
    });

    // AC3: the next request scoped to acme by session is FORBIDDEN, by their key UNAUTHENTICATED.
    expect(codes((await gql(yoga, COUNTERS, session)).body)).toEqual(['FORBIDDEN']);
    expect(codes((await gql(yoga, COUNTERS, key)).body)).toEqual(['UNAUTHENTICATED']);
    const keyAgain = await gql(yoga, '{ members { edges { node { role } } } }', key);
    expect(codes(keyAgain.body)).toEqual(['UNAUTHENTICATED']);
    // REQ-SEC-001: their globex membership is untouched and still works.
    const me = await gql(
      yoga,
      '{ me { memberships { role tenant { slug } } } }',
      await bearer(leaver, null),
    );
    expect(me.body.data.me.memberships).toEqual([{ role: 'VIEWER', tenant: { slug: 'globex' } }]);
    expect((await gql(yoga, COUNTERS, await bearer(leaver, 'globex'))).body.errors).toBeUndefined();
    expect(logger.lines.map((l) => JSON.stringify(l)).join('\n')).not.toContain(secret);
  });

  it('WP-803 AC3 a removed developer loses tenant access on the next request', async () => {
    const dev = await asUser('developer');
    expect((await gql(yoga, COUNTERS, dev)).body.errors).toBeUndefined();
    const r = await gql(yoga, REMOVE, await asUser('admin'), { id: U.developer });
    expect(r.body.data.removeMember).toEqual({ deletedId: U.developer, errors: [] });
    expect(codes((await gql(yoga, COUNTERS, dev)).body)).toEqual(['FORBIDDEN']);
    expect((await auditRows(T.acme)).at(-1)).toMatchObject({
      entity_id: U.developer,
      before: { userId: U.developer, role: 'developer' },
    });
  });
});

describe('WP-803 AC2 #359 the last admin stays', () => {
  it('WP-803 AC2 #359 removing the only admin answers the last-admin UserError and changes nothing', async () => {
    const before = await memberIds(T.acme);
    expect(before.filter((m) => m.endsWith(':admin'))).toEqual([`${U.admin}:admin`]);
    const audits = (await auditRows(T.acme)).length;
    const r = await gql(yoga, REMOVE, await asUser('admin'), { id: U.admin });
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.removeMember).toEqual({
      deletedId: null,
      errors: [
        {
          field: ['userId'],
          code: 'CONFIG_INVALID',
          message: 'A tenant must keep at least one admin',
        },
      ],
    });
    expect(await memberIds(T.acme)).toEqual(before);
    expect(await auditRows(T.acme)).toHaveLength(audits);
  });
});

describe('WP-803 AC4 REQ-SEC-001 who may remove, and whom', () => {
  it.each(['operator', 'viewer'] as const)(
    'WP-803 AC4 section 15 removeMember as %s is FORBIDDEN and changes nothing',
    async (role) => {
      const before = await memberIds(T.acme);
      const r = await gql(yoga, REMOVE, await asUser(role), { id: U.viewer });
      expect(codes(r.body)).toEqual(['FORBIDDEN']);
      expect(await memberIds(T.acme)).toEqual(before);
    },
  );

  it('WP-803 AC4 a developer-scoped key of the admin is FORBIDDEN', async () => {
    const created = await gql(
      yoga,
      'mutation { createApiKey(name: "dev", scopes: ["developer"]) { secret } }',
      await asUser('admin'),
    );
    const r = await gql(
      yoga,
      REMOVE,
      { 'x-api-key': created.body.data.createApiKey.secret as string },
      { id: U.viewer },
    );
    expect(codes(r.body)).toEqual(['FORBIDDEN']);
  });

  it.each([
    ['an acme-only member', U.operator],
    ['an unknown user', randomUUID()],
    ['a malformed id', 'not-a-uuid'],
  ])(
    'WP-803 AC4 REQ-SEC-001 the globex admin removing %s gets NOT_FOUND; acme is untouched',
    async (_, id) => {
      const acme = await memberIds(T.acme);
      const globex = await memberIds(T.globex);
      const audits = (await auditRows(T.globex)).length;
      const r = await gql(yoga, REMOVE, { 'x-api-key': globexAdminKey }, { id });
      expect(codes(r.body)).toEqual(['NOT_FOUND']);
      expect(await memberIds(T.acme)).toEqual(acme);
      expect(await memberIds(T.globex)).toEqual(globex);
      expect(await auditRows(T.globex)).toHaveLength(audits);
    },
  );
});
