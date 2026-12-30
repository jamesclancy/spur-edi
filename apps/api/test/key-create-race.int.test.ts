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
import type { AuditWriter } from '@spur/graphql';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { dbAuditWriter } from '../src/audit.ts';
import { createAuthenticator } from '../src/auth.ts';
import { createApiServer } from '../src/server.ts';
import { databaseAdminSource } from '../src/sources/admin.ts';
import { realSources } from '../src/sources/index.ts';
import { databaseMfaPolicy } from '../src/sources/tenant-settings.ts';
import { captureLogger, channelDeps, gql } from './fakes.ts';

// WP-841b (REQ-API-013, REQ-API-008, REQ-SEC-005) against Testcontainers Postgres, as spur_app
// under RLS: a key created while its creator is being removed is either revoked by that removal
// or refused, never left live. The removal and the create run on two connection pools, each
// behind its own API server; a gate in an audit writer holds one transaction open before commit,
// and the test watches pg_stat_activity until the other waits on a lock. No sleeps decide the
// order. Keys are checked through the real key verification path (apps/api/src/auth.ts).

// AC3 shows that no raw key is generated when the create is refused: count the calls.
vi.mock('@spur/db', async (importOriginal) => {
  const real = await importOriginal<typeof import('@spur/db')>();
  return { ...real, generateApiKeyFor: vi.fn(real.generateApiKeyFor) };
});

const env = inject('env');
const T = SEED_IDS.tenants;
const U = SEED_IDS.users;
let now = new Date('2026-12-29T09:00:00.000Z');
const clock = { now: () => now };
const REMOVER = 'wp841b-remove';
const CREATOR = 'wp841b-create';

let database: string;
let owner: DbClient;
let appRemove: DbClient;
let appCreate: DbClient;
/** A superuser session: pg_stat_activity shows it the wait events of every role. */
let monitor: pg.Client;
const logger = captureLogger();

/** A gate an audit writer stops at, after writing the entry, until the test opens it. */
interface Gate {
  action: string;
  /** Resolves once the writer has written the gated entry and stopped. */
  reached: Promise<void>;
  open: () => void;
  reach: () => void;
  opened: Promise<void>;
}
const gates: { remove: Gate | null; create: Gate | null } = { remove: null, create: null };
/** Requests a race test started; afterEach waits for them. */
const inflight: Promise<unknown>[] = [];
/** Every gate made; afterEach opens them, so a failed assertion never leaves a transaction open. */
const made: Gate[] = [];
function gate(side: 'remove' | 'create', action: string): Gate {
  let reach!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const g = { action, reached, open, reach, opened };
  gates[side] = g;
  made.push(g);
  return g;
}
/** The API's audit writer, stopping at the side's gate inside the mutation's transaction. */
function gatedWriter(db: DbClient, side: 'remove' | 'create'): AuditWriter {
  const real = dbAuditWriter(createAuditRepository(db.db));
  return {
    async write(row, tx) {
      await real.write(row, tx);
      const g = gates[side];
      if (g !== null && row.action === g.action) {
        gates[side] = null;
        g.reach();
        await g.opened;
      }
    },
  };
}

function server(db: DbClient, side: 'remove' | 'create') {
  return createApiServer({
    authenticator: createAuthenticator({
      verifier: new OidcTokenVerifier({ issuer: `${env.oidc}/spur-local`, audience: 'spur-api' }),
      repo: createIdentityRepository(db.db),
      clock,
      userinfo: new OidcUserinfoClient({ issuer: `${env.oidc}/spur-local` }),
      profiles: createMembersRepository(db.db),
      mfaPolicy: databaseMfaPolicy(db.db),
    }),
    clock,
    production: false,
    blobs: new MemoryBlobStore({ clock }),
    auditWriter: gatedWriter(db, side),
    sources: realSources({
      ...channelDeps(),
      db: db.db,
      tracking: createMemoryTrackingStore({ clock }),
      blobs: new MemoryBlobStore({ clock }),
      search: new MemorySearchIndex(),
      snapshots: new MemoryConfigSnapshots(),
      clock,
    }),
    logger,
    ready: async () => true,
  });
}
let removeApi: ReturnType<typeof createApiServer>;
let createApi: ReturnType<typeof createApiServer>;

beforeAll(async () => {
  database = `spur_race_${randomBytes(6).toString('hex')}`;
  const base = { host: env.pg.host, port: env.pg.port };
  const superuser = { ...base, user: 'postgres', password: env.pg.superuserPassword };
  const admin = new pg.Client({ ...superuser, database: 'postgres' });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database} OWNER spur_owner`);
  await admin.end();
  owner = createDbClient({ ...base, database, user: 'spur_owner', password: env.pg.ownerPassword });
  const migrator = await owner.pool.connect();
  await migrateUp(migrator);
  migrator.release();
  await seed(owner.db);
  const app = { ...base, database, user: 'spur_app', password: env.pg.appPassword };
  appRemove = createDbClient({ ...app, applicationName: REMOVER });
  appCreate = createDbClient({ ...app, applicationName: CREATOR });
  monitor = new pg.Client({ ...superuser, database });
  await monitor.connect();
  removeApi = server(appRemove, 'remove');
  createApi = server(appCreate, 'create');
});
afterEach(async () => {
  gates.remove = null;
  gates.create = null;
  for (const g of made.splice(0)) g.open();
  // A failed test's requests finish here, before the next test counts rows.
  await Promise.allSettled(inflight.splice(0));
});
afterAll(async () => {
  await monitor?.end();
  await appCreate?.close();
  await appRemove?.close();
  await owner?.close();
});

/**
 * Resolves true once a backend of the pool named `applicationName` waits on a lock in a
 * statement matching `statement`, or false if `settled` turns true first (it never waited).
 * Polls pg_stat_activity; the order of the race never depends on a timer.
 */
async function waitsOnLock(
  applicationName: string,
  statement: RegExp,
  settled: () => boolean,
): Promise<boolean> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (settled()) return false;
    const { rows } = await monitor.query<{ query: string }>(
      `SELECT query FROM pg_stat_activity
        WHERE datname = $1 AND application_name = $2 AND wait_event_type = 'Lock'`,
      [database, applicationName],
    );
    if (rows.some((r) => statement.test(r.query))) return true;
  }
  throw new Error(`${applicationName} neither settled nor waited on a lock`);
}

/** The promise, and whether it has settled yet. */
function track<T>(promise: Promise<T>) {
  inflight.push(promise);
  let done = false;
  void promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  return { promise, settled: () => done };
}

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
const session = async (username: string, tenant = 'acme') => ({
  authorization: `Bearer ${await tokenFor(username)}`,
  'x-spur-tenant': tenant,
});

/** Stores a key as the owner (no audit), as if `createdBy` had created it earlier. */
async function addKey(tenantId: string, createdBy: string, scopes: string[]) {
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
    }),
  );
  return { id, secret, header: { 'x-api-key': secret } };
}
const setRole = (tenantId: string, userId: string, role: 'admin' | 'viewer') =>
  withTenant(owner.db, tenantId, (tx) =>
    tx
      .insert(membership)
      .values({ tenantId, userId, role })
      .onConflictDoUpdate({ target: [membership.tenantId, membership.userId], set: { role } }),
  );
const keysBy = (tenantId: string, createdBy: string) =>
  withTenant(owner.db, tenantId, async (tx) => {
    const { rows } = await tx.execute(
      sql`SELECT id, revoked_at, key_hash FROM api_key WHERE created_by = ${createdBy} ORDER BY id`,
    );
    return rows.map((r) => ({
      id: String(r.id),
      revoked_at: r.revoked_at === null ? null : new Date(String(r.revoked_at)),
      key_hash: String(r.key_hash),
    }));
  });
const auditRows = (tenantId: string, action: string) =>
  withTenant(owner.db, tenantId, async (tx) => {
    const { rows } = await tx.execute(
      sql`SELECT * FROM audit_event WHERE action = ${action} ORDER BY at, id`,
    );
    return rows;
  });

const codes = (body: { errors?: { extensions: { code: string } }[] }) =>
  body.errors?.map((e) => e.extensions.code);
const COUNTERS = '{ counters { key } }';
const REMOVE = `mutation ($id: ID!) {
  removeMember(userId: $id) { deletedId errors { field code message } }
}`;
const CREATE = `mutation ($name: String!) {
  createApiKey(name: $name, scopes: ["admin"]) { apiKey { id } secret errors { code } }
}`;
const RAW_KEY = /spur_[0-9a-f]{32}/;
const HASH = /sha256\$/;
const logText = () => logger.lines.map((l) => JSON.stringify(l)).join('\n');

let adminKey: { header: { 'x-api-key': string } };

beforeAll(async () => {
  // The seed admin's key removes members; acme's only admin until a test promotes another.
  adminKey = await addKey(T.acme, U.admin, ['admin']);
});

describe('WP-841b AC3 AC4 AC7 a key created during its creator removal never stays live', () => {
  it('WP-841b AC3 AC7 REQ-API-013 REQ-SEC-005 when the removal locks first the create waits, then answers FORBIDDEN and writes nothing', async () => {
    // M: the developer, made an admin so that another admin exists; one earlier key, so the
    // removal writes a revokeApiKey entry after revokeByCreator ran, and the gate holds there.
    const M = U.developer;
    await setRole(T.acme, M, 'admin');
    const earlier = await addKey(T.acme, M, ['admin']);
    const mSession = await session('developer@spur.local');
    const keysBefore = await keysBy(T.acme, M);
    const createsBefore = (await auditRows(T.acme, 'createApiKey')).length;
    now = new Date('2026-12-29T10:00:00.000Z');

    const held = gate('remove', 'revokeApiKey');
    const removal = track(gql(removeApi, REMOVE, adminKey.header, { id: M }));
    await held.reached;
    const generated = vi.mocked(generateApiKeyFor).mock.calls.length;
    const logsBefore = logger.lines.length;
    const create = track(gql(createApi, CREATE, mSession, { name: 'during removal' }));
    // The create is blocked on M's membership row, which the removal locked and deleted.
    expect(await waitsOnLock(CREATOR, /for share/i, create.settled)).toBe(true);
    held.open();
    expect((await removal.promise).body.data.removeMember).toEqual({ deletedId: M, errors: [] });
    const refused = await create.promise;

    expect(codes(refused.body)).toEqual(['FORBIDDEN']);
    expect(refused.body.data?.createApiKey ?? null).toBeNull();
    // No new key row (the earlier one is now revoked), no createApiKey entry, no raw key.
    const keysAfter = await keysBy(T.acme, M);
    expect(keysAfter.map((k) => k.id)).toEqual(keysBefore.map((k) => k.id));
    expect(keysAfter.map((k) => k.id)).toEqual([earlier.id]);
    expect(keysAfter[0]?.revoked_at).toEqual(now);
    expect(await auditRows(T.acme, 'createApiKey')).toHaveLength(createsBefore);
    expect(vi.mocked(generateApiKeyFor).mock.calls.length).toBe(generated);
    // AC7: neither the refused response nor the logs hold a key or a hash.
    const response = JSON.stringify(refused.body);
    const logs = logger.lines
      .slice(logsBefore)
      .map((l) => JSON.stringify(l))
      .join('\n');
    for (const text of [response, logs, logText()]) {
      expect(text).not.toMatch(RAW_KEY);
      expect(text).not.toMatch(HASH);
    }
  });

  it('WP-841b AC4 AC7 REQ-API-013 REQ-API-008 REQ-SEC-005 when the create locks first the removal waits, then revokes and audits the new key', async () => {
    // M: the operator, made an admin so that another admin exists.
    const M = U.operator;
    await setRole(T.acme, M, 'admin');
    const mSession = await session('operator@spur.local');
    now = new Date('2026-12-29T11:00:00.000Z');

    const held = gate('create', 'createApiKey');
    const create = track(gql(createApi, CREATE, mSession, { name: 'before removal' }));
    await held.reached;
    now = new Date('2026-12-29T11:05:00.000Z');
    const removal = track(gql(removeApi, REMOVE, adminKey.header, { id: M }));
    // The removal is blocked by the create's share lock on M's membership row.
    expect(await waitsOnLock(REMOVER, /for update/i, removal.settled)).toBe(true);
    held.open();
    const created = await create.promise;
    expect(created.body.errors).toBeUndefined();
    const { apiKey: key, secret } = created.body.data.createApiKey as {
      apiKey: { id: string };
      secret: string;
    };
    expect((await removal.promise).body.data.removeMember).toEqual({ deletedId: M, errors: [] });

    const [row] = (await keysBy(T.acme, M)).filter((k) => k.id === key.id);
    expect(row?.revoked_at).toEqual(now);
    const revocations = (await auditRows(T.acme, 'revokeApiKey')).filter(
      (r) => r.entity_id === key.id,
    );
    expect(revocations).toHaveLength(1);
    expect(revocations[0]).toMatchObject({
      entity_type: 'api_key',
      actor_id: U.admin,
      before: { name: 'before removal', scopes: ['admin'], revokedAt: null },
      after: { name: 'before removal', scopes: ['admin'], revokedAt: now.toISOString() },
    });
    // The real key check refuses the returned secret, and still does once M is a member again.
    const check = () => gql(removeApi, COUNTERS, { 'x-api-key': secret });
    expect(codes((await check()).body)).toEqual(['UNAUTHENTICATED']);
    await setRole(T.acme, M, 'admin');
    expect(codes((await check()).body)).toEqual(['UNAUTHENTICATED']);

    // AC7: the audit entries of this race hold no key hash, as a value or as a field name.
    const entries = [
      ...(await auditRows(T.acme, 'createApiKey')).filter((r) => r.entity_id === key.id),
      ...revocations,
      ...(await auditRows(T.acme, 'removeMember')).filter((r) => r.entity_id === M),
    ];
    expect(entries.map((e) => e.action).sort()).toEqual([
      'createApiKey',
      'removeMember',
      'revokeApiKey',
    ]);
    const stored = JSON.stringify(entries);
    expect(row?.key_hash).toMatch(HASH);
    expect(stored).not.toContain(row?.key_hash);
    expect(stored).not.toMatch(/key_hash|keyHash/);
    expect(stored).not.toContain(secret);
    expect(logText()).not.toContain(secret);
  });
});

describe('WP-841b AC6 createApiKey for a current member works as before', () => {
  const CREATE_VIEWER = 'mutation { createApiKey(name: "ci", scopes: ["viewer"]) { secret } }';

  it.each([
    ['a user session', () => session('admin@spur.local')],
    ['an API key principal', async () => adminKey.header],
  ])(
    'WP-841b AC6 REQ-API-008 REQ-SEC-005 through %s one key and one createApiKey entry; the secret authenticates',
    async (_, headers) => {
      const keysBefore = (await keysBy(T.acme, U.admin)).length;
      const createsBefore = (await auditRows(T.acme, 'createApiKey')).length;
      const r = await gql(removeApi, CREATE_VIEWER, await headers());
      expect(r.body.errors).toBeUndefined();
      const secret = r.body.data.createApiKey.secret as string;
      expect(secret).toMatch(RAW_KEY);
      expect(await keysBy(T.acme, U.admin)).toHaveLength(keysBefore + 1);
      expect(await auditRows(T.acme, 'createApiKey')).toHaveLength(createsBefore + 1);
      expect((await gql(createApi, COUNTERS, { 'x-api-key': secret })).body.errors).toBeUndefined();
    },
  );

  it('WP-841b AC6 REQ-SEC-001 a member of globex only gets no key in acme', async () => {
    // The developer was removed from acme in AC3; make them a globex admin only.
    await setRole(T.globex, U.developer, 'admin');
    const keysBefore = await keysBy(T.acme, U.developer);
    expect(keysBefore.every((k) => k.revoked_at !== null)).toBe(true);
    const createsBefore = (await auditRows(T.acme, 'createApiKey')).length;
    const r = await gql(removeApi, CREATE_VIEWER, await session('developer@spur.local', 'acme'));
    expect(r.body.data?.createApiKey ?? null).toBeNull();
    expect(codes(r.body)).toEqual(['FORBIDDEN']);
    // The source itself refuses too, whatever principal reached it: the membership decides.
    const source = databaseAdminSource(
      {
        db: appCreate.db,
        members: createMembersRepository(appCreate.db),
        apiKeys: createApiKeysRepository(),
        audit: createAuditRepository(appCreate.db),
      },
      T.acme,
      clock,
    );
    const record = vi.fn(async () => {});
    await expect(
      source.createApiKey({ name: 'x', scopes: ['viewer'], createdById: U.developer }, record),
    ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(record).not.toHaveBeenCalled();
    expect(await keysBy(T.acme, U.developer)).toEqual(keysBefore);
    expect(await auditRows(T.acme, 'createApiKey')).toHaveLength(createsBefore);
  });
});
