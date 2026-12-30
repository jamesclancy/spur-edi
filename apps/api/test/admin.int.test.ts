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
import { apiKey, appUser, membership } from '@spur/db/schema';
import type { TrackingStore } from '@spur/ports';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dbAuditWriter } from '../src/audit.ts';
import { createAuthenticator } from '../src/auth.ts';
import { createApiServer } from '../src/server.ts';
import { realSources } from '../src/sources/index.ts';
import { databaseMfaPolicy } from '../src/sources/tenant-settings.ts';
import { captureLogger, channelDeps, gql } from './fakes.ts';

// WP-505 AC1 to AC5, AC10 and AC11 against Testcontainers Postgres (WP-005 migrations and seed,
// as spur_app under RLS), the memory tracking store and mock-oauth2-server tokens.
const env = inject('env');
const T = SEED_IDS.tenants;
const U = SEED_IDS.users;
const clock = { now: () => new Date() };

let owner: DbClient;
let app: DbClient;
let tracking: TrackingStore;
let yoga: ReturnType<typeof createApiServer>;
const logger = captureLogger();
const globexAdminKeyId = randomUUID();
const globexAdminKey = generateApiKeyFor(globexAdminKeyId);
const COUNTER = `ctl:x12:isa:${randomUUID()}`;

beforeAll(async () => {
  const database = `spur_admin_${randomBytes(6).toString('hex')}`;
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
  tracking = createMemoryTrackingStore({ clock });
  for (let i = 0; i < 3; i += 1) {
    await tracking.allocateCounter(T.acme, COUNTER, { artifactId: randomUUID(), callIndex: 0 });
  }
  await tracking.allocateCounter(T.globex, `${COUNTER}:globex`, {
    artifactId: randomUUID(),
    callIndex: 0,
  });
  const repo = createIdentityRepository(app.db);
  yoga = createApiServer({
    authenticator: createAuthenticator({
      verifier: new OidcTokenVerifier({ issuer: `${env.oidc}/spur-local`, audience: 'spur-api' }),
      repo,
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
      tracking,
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

/** Headers of a seed user acting in acme. */
const asUser = async (role: 'admin' | 'developer' | 'operator' | 'viewer', tenant = 'acme') => ({
  authorization: `Bearer ${await tokenFor(`${role}@spur.local`)}`,
  'x-spur-tenant': tenant,
});
const codes = (body: { errors?: { extensions: { code: string } }[] }) =>
  body.errors?.map((e) => e.extensions.code);

const auditRows = (tenantId: string, action: string) =>
  withTenant(owner.db, tenantId, async (tx) => {
    const { rows } = await tx.execute(
      sql`SELECT * FROM audit_event WHERE action = ${action} ORDER BY at, id`,
    );
    return rows;
  });

const MEMBERS = `query ($first: Int, $after: String) {
  members(first: $first, after: $after) {
    edges { node { role user { id email } tenant { slug } } }
    pageInfo { hasNextPage endCursor }
  }
}`;

describe('AC1 REQ-API-002 REQ-SEC-001 members', () => {
  it('REQ-API-002 members pages by cursor and lists only the caller tenant', async () => {
    const headers = await asUser('admin');
    const first = await gql(yoga, MEMBERS, headers, { first: 3 });
    expect(first.body.errors).toBeUndefined();
    const page1 = first.body.data.members;
    expect(page1.edges).toHaveLength(3);
    expect(page1.pageInfo.hasNextPage).toBe(true);
    const second = await gql(yoga, MEMBERS, headers, { first: 3, after: page1.pageInfo.endCursor });
    const page2 = second.body.data.members;
    expect(page2.pageInfo.hasNextPage).toBe(false);
    const ids = [...page1.edges, ...page2.edges].map(
      (e: { node: { user: { id: string } } }) => e.node.user.id,
    );
    expect(ids.sort()).toEqual([U.admin, U.developer, U.operator, U.viewer].sort());
    const all = [...page1.edges, ...page2.edges].map(
      (e: { node: { tenant: { slug: string } } }) => e.node.tenant.slug,
    );
    expect(new Set(all)).toEqual(new Set(['acme']));
  });

  it('REQ-SEC-001 a globex admin key sees only globex members', async () => {
    const { body } = await gql(yoga, MEMBERS, { 'x-api-key': globexAdminKey });
    const users = body.data.members.edges.map((e: { node: { user: { id: string } } }) => e.node);
    expect(users.map((n: { user: { id: string } }) => n.user.id).sort()).toEqual(
      [U.admin, U.viewer].sort(),
    );
  });
});

describe('AC2 Q-072 setRole and inviteUser', () => {
  const SET_ROLE = `mutation ($id: ID!, $role: Role!) {
    setRole(userId: $id, role: $role) { membership { role } errors { code } }
  }`;
  // A developer-only operation (section 15); counters are read by every role since Q-225.
  const SAMPLE_UPLOAD =
    'mutation { createUpload(purpose: SAMPLE, filename: "probe.edi") { uploadKey } }';

  it('Q-070 setRole takes effect on the member next request, and is audited', async () => {
    const dev = await asUser('developer');
    expect((await gql(yoga, SAMPLE_UPLOAD, dev)).body.errors).toBeUndefined();
    const r = await gql(yoga, SET_ROLE, await asUser('admin'), {
      id: U.developer,
      role: 'OPERATOR',
    });
    expect(r.body.data.setRole.membership).toEqual({ role: 'OPERATOR' });
    expect(codes((await gql(yoga, SAMPLE_UPLOAD, dev)).body)).toEqual(['FORBIDDEN']);
    const rows = await auditRows(T.acme, 'setRole');
    expect(rows.at(-1)).toMatchObject({
      entity_type: 'membership',
      entity_id: U.developer,
      actor_id: U.admin,
      before: { userId: U.developer, role: 'developer' },
      after: { userId: U.developer, role: 'operator' },
    });
    await gql(yoga, SET_ROLE, await asUser('admin'), { id: U.developer, role: 'DEVELOPER' });
    expect((await gql(yoga, SAMPLE_UPLOAD, dev)).body.errors).toBeUndefined();
  });

  it('CR-089 inviteUser for an unknown email adds no membership: it invites by email', async () => {
    const count = async () =>
      (await owner.db.execute(sql`SELECT count(*)::int AS n FROM membership`)).rows[0]?.n;
    const before = await count();
    const auditBefore = (await auditRows(T.acme, 'inviteUser')).length;
    const { body } = await gql(
      yoga,
      'mutation { inviteUser(email: "nobody@spur.local", role: VIEWER) { membership { role } errors { code } } }',
      await asUser('admin'),
    );
    expect(body.data.inviteUser).toEqual({ membership: null, errors: [] });
    expect(await count()).toBe(before);
    expect((await auditRows(T.acme, 'inviteUser')).slice(auditBefore)).toEqual([
      expect.objectContaining({ entity_type: 'invitation' }),
    ]);
  });

  it('CR-039 WP-532 AC10 REQ-SEC-013 the seeded admin gets the verified email through mock-oauth2-server userinfo', async () => {
    // Clear the stored email: only userinfo can bring it back.
    await owner.db.execute(
      sql`UPDATE app_user SET email = '', name = '' WHERE id = ${U.admin}::uuid`,
    );
    // A fresh authenticator: the shared one has seen the admin already (CR-039 option A).
    const fresh = createAuthenticator({
      verifier: new OidcTokenVerifier({ issuer: `${env.oidc}/spur-local`, audience: 'spur-api' }),
      repo: createIdentityRepository(app.db),
      clock,
      userinfo: new OidcUserinfoClient({ issuer: `${env.oidc}/spur-local` }),
      profiles: createMembersRepository(app.db),
      mfaPolicy: databaseMfaPolicy(app.db),
    });
    const session = await fresh.authenticate(new Headers(await asUser('admin')));
    expect(await session.identity.getUsers([U.admin])).toEqual([
      { id: U.admin, email: 'admin@spur.local', name: 'Local Admin' },
    ]);
    const { rows } = await owner.db.execute(
      sql`SELECT email, name FROM app_user WHERE id = ${U.admin}::uuid`,
    );
    expect(rows).toEqual([{ email: 'admin@spur.local', name: 'Local Admin' }]);
  });

  it('Q-072 inviteUser adds a user who has signed in once', async () => {
    // First sign-in creates the app_user row (Q-070); the newcomer has no tenant yet.
    const newcomer = { authorization: `Bearer ${await tokenFor('newcomer@spur.local')}` };
    await gql(yoga, '{ me { user { id } } }', newcomer);
    const { body } = await gql(
      yoga,
      'mutation { inviteUser(email: "newcomer@spur.local", role: VIEWER) { membership { role user { email } } errors { code } } }',
      await asUser('admin'),
    );
    expect(body.data.inviteUser).toEqual({
      membership: { role: 'VIEWER', user: { email: 'newcomer@spur.local' } },
      errors: [],
    });
    const me = await gql(yoga, '{ me { memberships { role tenant { slug } } } }', newcomer);
    expect(me.body.data.me.memberships).toEqual([{ role: 'VIEWER', tenant: { slug: 'acme' } }]);
    expect((await auditRows(T.acme, 'inviteUser')).at(-1)).toMatchObject({ before: null });
  });

  it('Q-833 REQ-SEC-008 the last admin cannot demote themselves; nothing is written', async () => {
    const admins = async () =>
      (
        await withTenant(owner.db, T.acme, (tx) =>
          tx.execute(sql`SELECT user_id FROM membership WHERE role = 'admin'`),
        )
      ).rows.map((r) => r.user_id);
    expect(await admins()).toEqual([U.admin]);
    const setRoleAudits = (await auditRows(T.acme, 'setRole')).length;
    const inviteAudits = (await auditRows(T.acme, 'inviteUser')).length;
    const self = await gql(
      yoga,
      `mutation ($id: ID!) {
        setRole(userId: $id, role: VIEWER) { membership { role } errors { field code message } }
      }`,
      await asUser('admin'),
      { id: U.admin },
    );
    expect(self.body.errors).toBeUndefined();
    expect(self.body.data.setRole).toEqual({
      membership: null,
      errors: [
        {
          field: ['role'],
          code: 'CONFIG_INVALID',
          message: 'A tenant must keep at least one admin',
        },
      ],
    });
    // inviteUser of an existing member changes the role too, so it is refused the same way.
    const invite = await gql(
      yoga,
      'mutation { inviteUser(email: "admin@spur.local", role: OPERATOR) { membership { role } errors { code } } }',
      await asUser('admin'),
    );
    expect(invite.body.data.inviteUser).toEqual({
      membership: null,
      errors: [{ code: 'CONFIG_INVALID' }],
    });
    expect(await admins()).toEqual([U.admin]);
    expect(await auditRows(T.acme, 'setRole')).toHaveLength(setRoleAudits);
    expect(await auditRows(T.acme, 'inviteUser')).toHaveLength(inviteAudits);
  });

  it('REQ-SEC-001 setRole for a member of another tenant only is NOT_FOUND', async () => {
    const { body } = await gql(
      yoga,
      SET_ROLE,
      { 'x-api-key': globexAdminKey },
      {
        id: U.developer,
        role: 'ADMIN',
      },
    );
    expect(codes(body)).toEqual(['NOT_FOUND']);
    const { rows } = await withTenant(owner.db, T.globex, (tx) =>
      tx.execute(sql`SELECT user_id FROM membership WHERE user_id = ${U.developer}::uuid`),
    );
    expect(rows).toEqual([]);
  });
});

describe('AC3 REQ-SEC-005 API keys', () => {
  it('REQ-SEC-005 api key secret shown once, stored hashed, revocable', async () => {
    const admin = await asUser('admin');
    const created = await gql(
      yoga,
      'mutation { createApiKey(name: "ci", scopes: ["developer"]) { apiKey { id scopes } secret errors { code } } }',
      admin,
    );
    const { apiKey: key, secret } = created.body.data.createApiKey;
    expect(secret).toMatch(/^spur_[0-9a-f]{32}[A-Za-z0-9_-]{43}$/);
    expect(key.scopes).toEqual(['developer']);

    const { rows } = await withTenant(owner.db, T.acme, (tx) =>
      tx.execute(sql`SELECT * FROM api_key WHERE id = ${key.id}::uuid`),
    );
    expect(rows[0]?.key_hash).toMatch(/^sha256\$/);
    expect(JSON.stringify(rows)).not.toContain(secret);

    const listed = await gql(yoga, '{ apiKeys { id name revokedAt } }', admin);
    expect(listed.body.data.apiKeys).toContainEqual({ id: key.id, name: 'ci', revokedAt: null });
    expect(JSON.stringify(listed.body)).not.toContain(secret);

    const audit = (await auditRows(T.acme, 'createApiKey')).at(-1);
    expect(audit).toMatchObject({ entity_id: key.id, after: { scopes: ['developer'] } });
    expect(JSON.stringify(audit)).not.toContain(secret);

    const COUNTERS = '{ counters { key } }';
    expect((await gql(yoga, COUNTERS, { 'x-api-key': secret })).body.errors).toBeUndefined();
    const revoked = await gql(
      yoga,
      `mutation { revokeApiKey(id: "${key.id}") { deletedId } }`,
      admin,
    );
    expect(revoked.body.data.revokeApiKey.deletedId).toBe(key.id);
    expect(codes((await gql(yoga, COUNTERS, { 'x-api-key': secret })).body)).toEqual([
      'UNAUTHENTICATED',
    ]);
    expect((await auditRows(T.acme, 'revokeApiKey')).at(-1)).toMatchObject({ entity_id: key.id });
    expect(logger.lines.map((l) => JSON.stringify(l)).join('\n')).not.toContain(secret);
  });

  it('Q-071 an operator-scoped key of an admin cannot create keys', async () => {
    const created = await gql(
      yoga,
      'mutation { createApiKey(name: "ops", scopes: ["operator"]) { secret } }',
      await asUser('admin'),
    );
    const secret = created.body.data.createApiKey.secret as string;
    const { body } = await gql(
      yoga,
      'mutation { createApiKey(name: "x", scopes: ["admin"]) { secret } }',
      { 'x-api-key': secret },
    );
    expect(codes(body)).toEqual(['FORBIDDEN']);
  });

  it('REQ-SEC-001 another tenant cannot list or revoke the key', async () => {
    const { body: mine } = await gql(yoga, '{ apiKeys { id } }', await asUser('admin'));
    const acmeIds = mine.data.apiKeys.map((k: { id: string }) => k.id);
    const { body: theirs } = await gql(yoga, '{ apiKeys { id } }', { 'x-api-key': globexAdminKey });
    const globexIds = theirs.data.apiKeys.map((k: { id: string }) => k.id);
    expect(globexIds.sort()).toEqual([SEED_IDS.apiKeys.globex, globexAdminKeyId].sort());
    for (const id of acmeIds) expect(globexIds).not.toContain(id);
    const { body } = await gql(
      yoga,
      `mutation { revokeApiKey(id: "${acmeIds[0]}") { deletedId } }`,
      { 'x-api-key': globexAdminKey },
    );
    expect(codes(body)).toEqual(['NOT_FOUND']);
  });
});

describe('AC4 REQ-SEC-008 auditEvents', () => {
  const AUDIT = `query ($filter: AuditFilter, $first: Int, $after: String) {
    auditEvents(filter: $filter, first: $first, after: $after) {
      edges { node { id action entityType entityId actor { id } at } }
      pageInfo { hasNextPage endCursor }
    }
  }`;

  it('REQ-SEC-008 auditEvents filters by every AuditFilter field', async () => {
    const admin = await asUser('admin');
    const all = (await gql(yoga, AUDIT, admin, { first: 200 })).body.data.auditEvents.edges.map(
      (e: { node: unknown }) => e.node,
    );
    expect(all.length).toBeGreaterThan(3);
    const target = all.find((n: { action: string }) => n.action === 'setRole');
    const filter = {
      entityType: 'membership',
      entityId: target.entityId,
      actorId: U.admin,
      action: 'setRole',
      from: target.at,
      to: target.at,
    };
    const { body } = await gql(yoga, AUDIT, admin, { filter });
    expect(body.data.auditEvents.edges.map((e: { node: { id: string } }) => e.node.id)).toEqual([
      target.id,
    ]);
    const none = await gql(yoga, AUDIT, admin, { filter: { ...filter, actorId: U.viewer } });
    expect(none.body.data.auditEvents.edges).toEqual([]);
  });

  it('REQ-API-002 auditEvents pages in a stable order, newest first', async () => {
    const admin = await asUser('admin');
    const all = (await gql(yoga, AUDIT, admin, { first: 200 })).body.data.auditEvents.edges.map(
      (e: { node: { id: string } }) => e.node.id,
    );
    const paged: string[] = [];
    let after: string | null = null;
    for (;;) {
      const r = await gql(yoga, AUDIT, admin, { first: 2, after });
      const conn: {
        edges: { node: { id: string } }[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      } = r.body.data.auditEvents;
      paged.push(...conn.edges.map((e: { node: { id: string } }) => e.node.id));
      if (!conn.pageInfo.hasNextPage) break;
      after = conn.pageInfo.endCursor;
    }
    expect(paged).toEqual(all);
  });

  it.each([
    ['not-a-date', randomUUID()],
    ['2026-12-21T00:00:00.000Z', 'not-a-uuid'],
  ])('Q-075 a forged auditEvents cursor [%s, %s] is BAD_USER_INPUT', async (at, id) => {
    const after = Buffer.from(JSON.stringify([at, id]), 'utf8').toString('base64url');
    const { body } = await gql(yoga, AUDIT, await asUser('admin'), { after });
    expect(codes(body)).toEqual(['BAD_USER_INPUT']);
  });

  it('REQ-SEC-001 tenant B never sees tenant A events', async () => {
    const { body } = await gql(yoga, AUDIT, { 'x-api-key': globexAdminKey }, { first: 200 });
    const acmeIds = new Set(
      (await auditRows(T.acme, 'setRole')).map((r) => (r as { id: string }).id),
    );
    for (const e of body.data.auditEvents.edges) expect(acmeIds.has(e.node.id)).toBe(false);
  });
});

describe('AC5 REQ-CNT-002 counters', () => {
  const RESET = `mutation ($key: String!, $confirm: String!) {
    resetCounter(key: $key, value: 100, confirm: $confirm) { counter { key value } errors { code } }
  }`;

  it('REQ-CNT-002 counters lists values as decimal digits for a developer', async () => {
    const { body } = await gql(
      yoga,
      '{ counters(prefix: "ctl:x12") { key value } }',
      await asUser('developer'),
    );
    expect(body.data.counters).toEqual([{ key: COUNTER, value: '3' }]);
  });

  it('REQ-CNT-002 a wrong confirm returns a UserError and leaves the counter unchanged', async () => {
    const { body } = await gql(yoga, RESET, await asUser('admin'), {
      key: COUNTER,
      confirm: 'nope',
    });
    expect(body.data.resetCounter).toEqual({ counter: null, errors: [{ code: 'CONFIG_INVALID' }] });
    expect(await tracking.getCounter(T.acme, COUNTER)).toBe(3n);
  });

  it.each(['viewer', 'operator'] as const)(
    'REQ-CNT-002 Q-225 a %s reads counters',
    async (role) => {
      const { body } = await gql(
        yoga,
        '{ counters(prefix: "ctl:x12") { key value } }',
        await asUser(role),
      );
      expect(body.errors).toBeUndefined();
      expect(body.data.counters).toEqual([{ key: COUNTER, value: '3' }]);
    },
  );

  it.each(['viewer', 'operator', 'developer'] as const)(
    'REQ-CNT-002 Q-225 resetCounter as %s is FORBIDDEN',
    async (role) => {
      const { body } = await gql(yoga, RESET, await asUser(role), {
        key: COUNTER,
        confirm: COUNTER,
      });
      expect(codes(body)).toEqual(['FORBIDDEN']);
      expect(await tracking.getCounter(T.acme, COUNTER)).toBe(3n);
    },
  );

  it('REQ-CNT-002 the right confirm sets the value and audits old and new', async () => {
    const { body } = await gql(yoga, RESET, await asUser('admin'), {
      key: COUNTER,
      confirm: COUNTER,
    });
    expect(body.data.resetCounter.counter).toEqual({ key: COUNTER, value: '100' });
    expect(await tracking.getCounter(T.acme, COUNTER)).toBe(100n);
    expect((await auditRows(T.acme, 'resetCounter')).at(-1)).toMatchObject({
      entity_type: 'counter',
      before: { key: COUNTER, value: '3' },
      after: { key: COUNTER, value: '100' },
    });
  });

  it('REQ-SEC-001 another tenant neither sees nor resets the counter', async () => {
    const key = { 'x-api-key': globexAdminKey };
    const list = await gql(yoga, '{ counters { key } }', key);
    expect(list.body.data.counters).toEqual([{ key: `${COUNTER}:globex` }]);
    const reset = await gql(yoga, RESET, key, { key: COUNTER, confirm: COUNTER });
    expect(codes(reset.body)).toEqual(['NOT_FOUND']);
    expect(await tracking.getCounter(T.acme, COUNTER)).toBe(100n);
  });
});

describe('AC10 section 15 admin-only against Postgres', () => {
  const DOCS = [
    `mutation { setRole(userId: "${U.viewer}", role: ADMIN) { errors { code } } }`,
    'mutation { inviteUser(email: "viewer@spur.local", role: ADMIN) { errors { code } } }',
    'mutation { createApiKey(name: "x", scopes: ["viewer"]) { secret } }',
    `mutation { revokeApiKey(id: "${globexAdminKeyId}") { deletedId } }`,
    '{ members { edges { node { role } } } }',
    '{ apiKeys { id } }',
    '{ auditEvents { edges { node { id } } } }',
  ];
  const cases = (['developer', 'operator', 'viewer'] as const).flatMap((r) =>
    DOCS.map((d) => [r, d] as const),
  );
  it.each(cases)('section 15 as %s: %s is FORBIDDEN', async (role, doc) => {
    expect(codes((await gql(yoga, doc, await asUser(role))).body)).toEqual(['FORBIDDEN']);
  });
});

describe('REQ-SEC-015 WP-807 AC1 AC3 partner scopes against Postgres', () => {
  const SET_SCOPE = `mutation ($id: ID!, $scope: MembershipScopeInput) {
    setMemberScope(userId: $id, scope: $scope) {
      membership { role scope { partners { id } } } errors { field code } } }`;
  const PARTNERS = '{ partners(first: 50) { edges { node { id } } } }';
  const partnerIds = (body: { data: { partners: { edges: { node: { id: string } }[] } } }) =>
    body.data.partners.edges.map((e) => e.node.id).sort();
  const P = SEED_IDS.partners.acme;
  const viewerKeyId = randomUUID();
  const viewerKey = generateApiKeyFor(viewerKeyId);

  it('REQ-SEC-015 REQ-SEC-008 WP-807 AC1 AC3 the scope set by an admin applies to the next request of the member and of their key', async () => {
    const admin = await asUser('admin');
    const viewer = await asUser('viewer');
    // A key the viewer created earlier; it stores no scope of its own (Q-1037).
    await withTenant(owner.db, T.acme, (tx) =>
      tx.insert(apiKey).values({
        id: viewerKeyId,
        tenantId: T.acme,
        name: 'viewer key',
        keyHash: hashApiKey(viewerKey),
        scopes: ['viewer'],
        createdBy: U.viewer,
      }),
    );
    const key = { 'x-api-key': viewerKey };
    const all = partnerIds((await gql(yoga, PARTNERS, viewer)).body);
    expect(all).toEqual(expect.arrayContaining([P.self, P.retailco, P.bigbox]));
    try {
      const set = await gql(yoga, SET_SCOPE, admin, {
        id: U.viewer,
        scope: { partnerIds: [P.retailco] },
      });
      expect(set.body.data.setMemberScope).toEqual({
        membership: { role: 'VIEWER', scope: { partners: [{ id: P.retailco }] } },
        errors: [],
      });
      for (const headers of [viewer, key]) {
        expect(partnerIds((await gql(yoga, PARTNERS, headers)).body)).toEqual([P.retailco]);
        expect(codes((await gql(yoga, '{ channels { id } }', headers)).body)).toEqual([
          'FORBIDDEN',
        ]);
      }
      const me = await gql(yoga, '{ me { memberships { scope { partners { id } } } } }', viewer);
      // The viewer is also an unscoped member of globex.
      expect(me.body.data.me.memberships).toEqual(
        expect.arrayContaining([{ scope: { partners: [{ id: P.retailco }] } }, { scope: null }]),
      );
      expect((await auditRows(T.acme, 'setMemberScope')).at(-1)).toMatchObject({
        entity_type: 'membership',
        entity_id: U.viewer,
        actor_id: U.admin,
        before: { userId: U.viewer, role: 'viewer', scope: null },
        after: { scope: { partnerIds: [P.retailco], partnerGroupIds: [] } },
      });
      // Narrowing to another partner narrows the key at once.
      await gql(yoga, SET_SCOPE, admin, { id: U.viewer, scope: { partnerIds: [P.bigbox] } });
      expect(partnerIds((await gql(yoga, PARTNERS, key)).body)).toEqual([P.bigbox]);
      // An admin cannot be scoped; another tenant's partner is unknown here.
      const refused = await gql(yoga, SET_SCOPE, admin, {
        id: U.admin,
        scope: { partnerIds: [P.retailco] },
      });
      expect(refused.body.data.setMemberScope.errors).toEqual([
        { field: ['scope'], code: 'CONFIG_INVALID' },
      ]);
      const foreign = await gql(yoga, SET_SCOPE, admin, {
        id: U.viewer,
        scope: { partnerIds: [SEED_IDS.partners.globex.retailco] },
      });
      expect(foreign.body.data.setMemberScope.errors).toEqual([
        { field: ['scope', 'partnerIds'], code: 'NOT_FOUND' },
      ]);
    } finally {
      await gql(yoga, SET_SCOPE, admin, { id: U.viewer, scope: null });
    }
    expect(partnerIds((await gql(yoga, PARTNERS, key)).body)).toEqual(all);
  });
});

// Last: adds 260 members to acme, which the member-count assertions above do not expect.
describe('AC1 REQ-API-002 members page sizes against Postgres', () => {
  it('REQ-API-002 members defaults to 50 and caps at 200', async () => {
    const ids = Array.from({ length: 260 }, () => randomUUID());
    await owner.db.insert(appUser).values(
      ids.map((id, i) => ({
        id,
        oidcSubject: `bulk-${id}`,
        email: `bulk${i}@x.test`,
        name: 'B',
      })),
    );
    await withTenant(owner.db, T.acme, (tx) =>
      tx
        .insert(membership)
        .values(ids.map((userId) => ({ tenantId: T.acme, userId, role: 'viewer' }))),
    );
    const headers = await asUser('admin');
    const byDefault = await gql(yoga, MEMBERS, headers);
    expect(byDefault.body.data.members.edges).toHaveLength(50);
    expect(byDefault.body.data.members.pageInfo.hasNextPage).toBe(true);
    const capped = await gql(yoga, MEMBERS, headers, { first: 500 });
    expect(capped.body.data.members.edges).toHaveLength(200);
    expect(capped.body.data.members.pageInfo.hasNextPage).toBe(true);
  });
});
