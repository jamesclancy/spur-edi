import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiKey } from '../schema/index.ts';
import { generateApiKeyFor, hashApiKey } from '../src/api-key.ts';
import { createDbClient, type DbClient } from '../src/client.ts';
import { createIdentityRepository, type IdentityRepository } from '../src/identity.ts';
import { seed } from '../src/seed.ts';
import { SEED_IDS, SEED_USERS } from '../src/seed-data.ts';
import { withTenant } from '../src/tenant.ts';
import { migratedDatabase, sqlState } from './helpers.ts';

let owner: DbClient;
let app: DbClient;
let repo: IdentityRepository;
const T = SEED_IDS.tenants;
const U = SEED_IDS.users;
const KEY_ID = randomUUID();

const toConfig = (c: {
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: unknown;
}) => ({
  host: c.host,
  port: c.port,
  database: c.database,
  user: c.user,
  password: c.password,
});

beforeAll(async () => {
  const db = await migratedDatabase();
  owner = createDbClient(toConfig(db.owner));
  app = createDbClient(toConfig(db.app));
  await seed(owner.db);
  await withTenant(owner.db, T.globex, (tx) =>
    tx.insert(apiKey).values({
      id: KEY_ID,
      tenantId: T.globex,
      name: 'ci',
      keyHash: hashApiKey(generateApiKeyFor(KEY_ID)),
      scopes: ['viewer'],
      createdBy: U.viewer,
    }),
  );
  repo = createIdentityRepository(app.db);
});
afterAll(async () => {
  await owner?.close();
  await app?.close();
});

describe('WP-501 identity functions (migration 0002)', () => {
  it('Q-070 membershipsOfUser lists every tenant of the user, across RLS', async () => {
    expect(await repo.membershipsOfUser(U.viewer)).toEqual([
      {
        tenantId: T.acme,
        tenantSlug: 'acme',
        tenantName: 'Acme Corporation',
        role: 'viewer',
        scope: null,
      },
      {
        tenantId: T.globex,
        tenantSlug: 'globex',
        tenantName: 'Globex',
        role: 'viewer',
        scope: null,
      },
    ]);
    expect(await repo.membershipsOfUser(U.admin)).toHaveLength(1);
  });

  it('Q-070 AC14 ensureUser creates exactly one app_user row; a repeat creates none', async () => {
    const subject = `new-${randomUUID()}`;
    const first = await repo.ensureUser({
      id: randomUUID(),
      oidcSubject: subject,
      email: 'n@x.test',
      name: 'N',
    });
    const again = await repo.ensureUser({
      id: randomUUID(),
      oidcSubject: subject,
      email: 'n@x.test',
      name: 'N',
    });
    expect(again).toEqual(first);
    const { rows } = await owner.db.execute(
      sql`SELECT count(*)::int AS n FROM app_user WHERE oidc_subject = ${subject}`,
    );
    expect(rows[0]?.n).toBe(1);
    expect(await repo.membershipsOfUser(first.id)).toEqual([]);
  });

  it('REQ-SEC-005 apiKeyById finds a key of any tenant by id; an unknown id finds nothing', async () => {
    const row = await repo.apiKeyById(KEY_ID);
    expect(row).toMatchObject({
      id: KEY_ID,
      tenantId: T.globex,
      scopes: ['viewer'],
      revokedAt: null,
    });
    expect(row?.keyHash).toMatch(/^sha256\$/);
    expect(await repo.apiKeyById(randomUUID())).toBeNull();
  });

  it('REQ-SEC-005 touchApiKey sets last_used_at at most once a minute', async () => {
    const lastUsed = async () => {
      const { rows } = await withTenant(owner.db, T.globex, (tx) =>
        tx.execute(sql`SELECT last_used_at FROM api_key WHERE id = ${KEY_ID}::uuid`),
      );
      const value = rows[0]?.last_used_at;
      return value == null ? null : new Date(String(value)).toISOString();
    };
    const t0 = new Date('2026-12-21T09:00:00Z');
    await repo.touchApiKey(T.globex, KEY_ID, t0);
    await repo.touchApiKey(T.globex, KEY_ID, new Date(t0.getTime() + 30_000));
    expect(await lastUsed()).toBe(t0.toISOString());
    const t1 = new Date(t0.getTime() + 61_000);
    await repo.touchApiKey(T.globex, KEY_ID, t1);
    expect(await lastUsed()).toBe(t1.toISOString());
  });

  it('REQ-SEC-001 roleOf and usersByIds stay inside the tenant', async () => {
    expect(await repo.roleOf(T.acme, U.developer)).toBe('developer');
    expect(await repo.roleOf(T.globex, U.developer)).toBeNull();
    const users = await repo.usersByIds(T.globex, [U.viewer, U.admin, 'not-a-uuid']);
    expect(users.map((u) => u.email)).toEqual([SEED_USERS[3]?.email]);
  });

  it('REQ-SEC-001 spur_app setting the lookup values itself sees nothing more', async () => {
    const seen = await app.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.lookup_user_id', ${U.viewer}, true)`);
      await tx.execute(sql`SELECT set_config('app.lookup_api_key_id', ${KEY_ID}, true)`);
      const m = await tx.execute(sql`SELECT count(*)::int AS n FROM membership`);
      const k = await tx.execute(sql`SELECT count(*)::int AS n FROM api_key`);
      const t = await tx.execute(sql`SELECT count(*)::int AS n FROM tenant`);
      return [m.rows[0]?.n, k.rows[0]?.n, t.rows[0]?.n];
    });
    expect(seen).toEqual([0, 0, 0]);
  });

  it('REQ-SEC-001 spur_app still cannot write app_user directly', async () => {
    const insert = app.pool.query("INSERT INTO app_user VALUES ($1, 's', 'e', 'n')", [
      randomUUID(),
    ]);
    expect(await sqlState(insert)).toBe('42501');
  });

  it('WP-501 ping resolves against a live database', async () => {
    await expect(repo.ping()).resolves.toBeUndefined();
  });
});
