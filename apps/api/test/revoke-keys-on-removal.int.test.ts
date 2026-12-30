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
  type ApiKeysRepository,
  createApiKeysRepository,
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
import type { AuditEntry } from '@spur/graphql';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dbAuditWriter } from '../src/audit.ts';
import { createAuthenticator } from '../src/auth.ts';
import { createApiServer } from '../src/server.ts';
import { databaseAdminSource } from '../src/sources/admin.ts';
import { realSources } from '../src/sources/index.ts';
import { databaseMfaPolicy } from '../src/sources/tenant-settings.ts';
import { captureLogger, channelDeps, gql } from './fakes.ts';

// WP-841 (REQ-API-013, REQ-API-008, REQ-SEC-005, REQ-SEC-001) against Testcontainers Postgres
// (migrations and seed, as spur_app under RLS): removing a member revokes their keys in that
// tenant in the removal's transaction, audits each revocation, and re-adding the member never
// brings a key back. Requests go through the real key verification path (apps/api/src/auth.ts).
const env = inject('env');
const T = SEED_IDS.tenants;
const U = SEED_IDS.users;
/** The removal time: whole seconds, so Postgres keeps it exactly. */
let now = new Date('2026-12-29T10:00:00.000Z');
const clock = { now: () => now };
const EARLIER = new Date('2026-12-01T08:00:00.000Z');

let owner: DbClient;
let app: DbClient;
let yoga: ReturnType<typeof createApiServer>;
const logger = captureLogger();

beforeAll(async () => {
  const database = `spur_revoke_${randomBytes(6).toString('hex')}`;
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

interface TestKey {
  id: string;
  secret: string;
  header: { 'x-api-key': string };
}

/** Stores a key as the owner (no audit), as if `createdBy` had created it earlier. */
async function addKey(
  tenantId: string,
  createdBy: string,
  scopes: string[],
  revokedAt: Date | null = null,
): Promise<TestKey> {
  const id = randomUUID();
  const secret = generateApiKeyFor(id);
  await withTenant(owner.db, tenantId, (tx) =>
    tx.insert(apiKey).values({
      id,
      tenantId,
      name: `key ${id.slice(0, 8)}`,
      keyHash: hashApiKey(secret),
      scopes,
      createdBy,
      revokedAt,
    }),
  );
  return { id, secret, header: { 'x-api-key': secret } };
}

const revokedAtOf = (tenantId: string, id: string) =>
  withTenant(owner.db, tenantId, async (tx) => {
    const [row] = await tx
      .select({ revokedAt: apiKey.revokedAt })
      .from(apiKey)
      .where(eq(apiKey.id, id));
    return row?.revokedAt ?? null;
  });
const auditRows = (tenantId: string, action: string) =>
  withTenant(owner.db, tenantId, async (tx) => {
    const { rows } = await tx.execute(
      sql`SELECT * FROM audit_event WHERE action = ${action} ORDER BY at, id`,
    );
    return rows;
  });
const isMember = (tenantId: string, userId: string) =>
  withTenant(owner.db, tenantId, async (tx) => {
    const { rows } = await tx.execute(
      sql`SELECT 1 FROM membership WHERE tenant_id = ${tenantId} AND user_id = ${userId}`,
    );
    return rows.length === 1;
  });
const reAdd = (tenantId: string, userId: string, role: 'admin' | 'viewer') =>
  withTenant(owner.db, tenantId, (tx) => tx.insert(membership).values({ tenantId, userId, role }));

const codes = (body: { errors?: { extensions: { code: string } }[] }) =>
  body.errors?.map((e) => e.extensions.code);
const COUNTERS = '{ counters { key } }';
const works = async (key: TestKey) => (await gql(yoga, COUNTERS, key.header)).body.errors;
const REMOVE = `mutation ($id: ID!) {
  removeMember(userId: $id) { deletedId errors { field code message } }
}`;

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

let acmeAdmin: TestKey;

describe("WP-841 AC1 AC2 AC5 removal revokes the member's keys", () => {
  let live1: TestKey;
  let live2: TestKey;
  let old: TestKey;
  let operatorKey: TestKey;
  let adminOwn: TestKey;

  beforeAll(async () => {
    acmeAdmin = await addKey(T.acme, U.admin, ['admin']);
    live1 = await addKey(T.acme, U.developer, ['developer']);
    live2 = await addKey(T.acme, U.developer, ['viewer']);
    old = await addKey(T.acme, U.developer, ['developer'], EARLIER);
    operatorKey = await addKey(T.acme, U.operator, ['operator']);
    adminOwn = await addKey(T.acme, U.admin, ['viewer']);
  });

  it('WP-841 AC1 REQ-API-013 REQ-API-008 removing a member with three keys revokes the two live ones at the removal time and audits each', async () => {
    expect(await works(live1)).toBeUndefined();
    expect(await works(live2)).toBeUndefined();
    now = new Date('2026-12-29T10:00:00.000Z');

    const r = await gql(yoga, REMOVE, acmeAdmin.header, { id: U.developer });
    expect(r.body.errors).toBeUndefined();
    expect(r.body.data.removeMember).toEqual({ deletedId: U.developer, errors: [] });

    expect(await revokedAtOf(T.acme, live1.id)).toEqual(now);
    expect(await revokedAtOf(T.acme, live2.id)).toEqual(now);
    expect(await revokedAtOf(T.acme, old.id)).toEqual(EARLIER);

    const removals = await auditRows(T.acme, 'removeMember');
    expect(removals).toHaveLength(1);
    expect(removals[0]).toMatchObject({
      entity_type: 'membership',
      entity_id: U.developer,
      actor_id: U.admin,
      before: { userId: U.developer, role: 'developer' },
      after: null,
    });
    const revocations = await auditRows(T.acme, 'revokeApiKey');
    expect(revocations.map((row) => row.entity_id).sort()).toEqual([live1.id, live2.id].sort());
    const live1Row = revocations.find((row) => row.entity_id === live1.id);
    expect(live1Row).toMatchObject({
      entity_type: 'api_key',
      actor_id: U.admin,
      before: { name: `key ${live1.id.slice(0, 8)}`, scopes: ['developer'], revokedAt: null },
      after: {
        name: `key ${live1.id.slice(0, 8)}`,
        scopes: ['developer'],
        revokedAt: now.toISOString(),
      },
    });
    // REQ-SEC-005: neither the key nor its hash reaches the audit log or the logs.
    const stored = JSON.stringify(revocations);
    for (const k of [live1, live2]) {
      expect(stored).not.toContain(k.secret);
      expect(stored).not.toContain(hashApiKey(k.secret).slice(0, 12));
    }
    expect(stored).not.toMatch(/keyHash|key_hash/);
    const logs = logger.lines.map((l) => JSON.stringify(l)).join('\n');
    for (const k of [live1, live2]) expect(logs).not.toContain(k.secret);
    // Searching by entity type finds them beside manual revocations.
    const search = await gql(
      yoga,
      '{ auditEvents(filter: { entityType: "api_key" }, first: 10) { edges { node { action entityId } } } }',
      acmeAdmin.header,
    );
    expect(search.body.errors).toBeUndefined();
    const found = search.body.data.auditEvents.edges.map(
      (e: { node: { action: string; entityId: string } }) => e.node,
    );
    expect(found).toEqual(
      expect.arrayContaining([
        { action: 'revokeApiKey', entityId: live1.id },
        { action: 'revokeApiKey', entityId: live2.id },
      ]),
    );
  });

  it('WP-841 AC5 keys other members created in the tenant are untouched and still work', async () => {
    expect(await revokedAtOf(T.acme, operatorKey.id)).toBeNull();
    expect(await revokedAtOf(T.acme, adminOwn.id)).toBeNull();
    expect(await revokedAtOf(T.acme, acmeAdmin.id)).toBeNull();
    expect(await revokedAtOf(T.acme, SEED_IDS.apiKeys.acme)).toBeNull();
    expect(await works(operatorKey)).toBeUndefined();
    expect(await works(adminOwn)).toBeUndefined();
  });

  it('WP-841 AC2 REQ-SEC-005 re-adding the removed user as admin leaves the old keys revoked; a new key works', async () => {
    await reAdd(T.acme, U.developer, 'admin');
    for (const k of [live1, live2, old]) {
      expect(codes((await gql(yoga, COUNTERS, k.header)).body)).toEqual(['UNAUTHENTICATED']);
    }
    // The re-added admin's session creates a key through the API; that one authenticates.
    const session = {
      authorization: `Bearer ${await tokenFor('developer@spur.local')}`,
      'x-spur-tenant': 'acme',
    };
    const created = await gql(
      yoga,
      'mutation { createApiKey(name: "after", scopes: ["admin"]) { secret errors { code } } }',
      session,
    );
    expect(created.body.errors).toBeUndefined();
    const secret = created.body.data.createApiKey.secret as string;
    expect((await gql(yoga, COUNTERS, { 'x-api-key': secret })).body.errors).toBeUndefined();
    // The old ones are still refused, with the same answer as an unknown key.
    expect(codes((await gql(yoga, COUNTERS, live1.header)).body)).toEqual(['UNAUTHENTICATED']);
    expect(await revokedAtOf(T.acme, live1.id)).toEqual(new Date('2026-12-29T10:00:00.000Z'));
  });
});

describe("WP-841 AC4 REQ-SEC-001 removal from one tenant revokes only that tenant's keys", () => {
  it('WP-841 AC4 REQ-SEC-001 the viewer removed from acme keeps working globex keys', async () => {
    // The seed makes the viewer a member of acme and globex.
    const inAcme = await addKey(T.acme, U.viewer, ['viewer']);
    const inGlobex = await addKey(T.globex, U.viewer, ['viewer']);
    expect(await works(inAcme)).toBeUndefined();
    expect(await works(inGlobex)).toBeUndefined();
    const globexAudits = (await auditRows(T.globex, 'revokeApiKey')).length;
    now = new Date('2026-12-29T11:00:00.000Z');

    const r = await gql(yoga, REMOVE, acmeAdmin.header, { id: U.viewer });
    expect(r.body.data.removeMember).toEqual({ deletedId: U.viewer, errors: [] });

    expect(await revokedAtOf(T.acme, inAcme.id)).toEqual(now);
    expect(codes((await gql(yoga, COUNTERS, inAcme.header)).body)).toEqual(['UNAUTHENTICATED']);
    expect(await revokedAtOf(T.globex, inGlobex.id)).toBeNull();
    expect(await revokedAtOf(T.globex, SEED_IDS.apiKeys.globex)).toBeNull();
    expect(await works(inGlobex)).toBeUndefined();
    expect(await auditRows(T.globex, 'revokeApiKey')).toHaveLength(globexAudits);
    expect(await isMember(T.globex, U.viewer)).toBe(true);
  });
});

describe('WP-841 AC3 atomicity: a failed revocation or audit rolls the removal back', () => {
  /** An admin source over Postgres for acme, as the API builds it, with `apiKeys` replaced. */
  function source(apiKeys: ApiKeysRepository) {
    return databaseAdminSource(
      {
        db: app.db,
        members: createMembersRepository(app.db),
        apiKeys,
        audit: createAuditRepository(app.db),
      },
      T.acme,
      clock,
    );
  }
  /** Writes each entry as the API's audit log would; `failOn` throws instead, at that call. */
  function recorder(failOn: ((entry: AuditEntry, n: number) => boolean) | null = null) {
    let n = 0;
    return async (entry: AuditEntry, tx?: unknown) => {
      n += 1;
      if (failOn?.(entry, n)) throw new Error('injected audit failure');
      await createAuditRepository(app.db).insert(
        {
          id: randomUUID(),
          tenantId: T.acme,
          actorId: U.admin,
          action: entry.action,
          entityType: entry.entityType,
          entityId: entry.entityId,
          before: entry.before ?? null,
          after: entry.after ?? null,
          at: clock.now(),
        },
        tx as never,
      );
    };
  }
  async function state(keys: TestKey[]) {
    return {
      member: await isMember(T.acme, U.operator),
      revoked: await Promise.all(keys.map((k) => revokedAtOf(T.acme, k.id))),
      removals: (await auditRows(T.acme, 'removeMember')).length,
      revocations: (await auditRows(T.acme, 'revokeApiKey')).length,
    };
  }
  it.each([
    [
      'the repository throws after revoking',
      () => {
        const real = createApiKeysRepository();
        return source({
          ...real,
          revokeByCreator: async (tx, tenantId, createdBy, at) => {
            await real.revokeByCreator(tx, tenantId, createdBy, at);
            throw new Error('injected repository failure');
          },
        });
      },
      recorder(),
    ],
    [
      'the second key audit throws',
      () => source(createApiKeysRepository()),
      // Entry 1 is removeMember, entry 2 the first key's revokeApiKey, entry 3 the second's.
      recorder((entry, n) => entry.action === 'revokeApiKey' && n === 3),
    ],
  ])(
    'WP-841 AC3 when %s the membership stays, no key is revoked and no audit entry is written',
    async (_, make, record) => {
      const keys = [
        await addKey(T.acme, U.operator, ['operator']),
        await addKey(T.acme, U.operator, ['viewer']),
      ];
      const before = await state(keys);
      expect(before.member).toBe(true);
      await expect(make().removeMember(U.operator, record)).rejects.toThrow(/injected/);
      expect(await state(keys)).toEqual(before);
      expect(before.revoked).toEqual([null, null]);
      for (const k of keys) expect(await works(k)).toBeUndefined();
    },
  );

  it('WP-841 AC3 a last-admin refusal revokes no key', async () => {
    // acme's admins: the seed admin and the developer re-added as admin above; demote the latter.
    await withTenant(owner.db, T.acme, (tx) =>
      tx.execute(
        sql`UPDATE membership SET role = 'viewer' WHERE tenant_id = ${T.acme} AND user_id = ${U.developer}`,
      ),
    );
    const key = await addKey(T.acme, U.admin, ['admin']);
    const before = (await auditRows(T.acme, 'revokeApiKey')).length;
    const r = await gql(yoga, REMOVE, acmeAdmin.header, { id: U.admin });
    expect(r.body.data.removeMember.errors).toEqual([
      {
        field: ['userId'],
        code: 'CONFIG_INVALID',
        message: 'A tenant must keep at least one admin',
      },
    ]);
    expect(await revokedAtOf(T.acme, key.id)).toBeNull();
    expect(await revokedAtOf(T.acme, acmeAdmin.id)).toBeNull();
    expect(await auditRows(T.acme, 'revokeApiKey')).toHaveLength(before);
    expect(await works(key)).toBeUndefined();
  });
});
