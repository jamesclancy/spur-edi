import { SpurError } from '@spur/domain';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiKey, partner, tenant } from '../schema/index.ts';
import { verifyApiKey } from '../src/api-key.ts';
import { createDbClient, type DbClient } from '../src/client.ts';
import { insertValidated, updateValidated } from '../src/jsonb.ts';
import { seed } from '../src/seed.ts';
import { SEED_IDS } from '../src/seed-data.ts';
import { withTenant } from '../src/tenant.ts';
import { migratedDatabase, withClient } from './helpers.ts';

let owner: DbClient;
let app: DbClient;
let ownerConfig: Awaited<ReturnType<typeof migratedDatabase>>['owner'];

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
  ownerConfig = db.owner;
  owner = createDbClient(toConfig(db.owner));
  app = createDbClient(toConfig(db.app));
});
afterAll(async () => {
  await owner?.close();
  await app?.close();
});

async function counts(): Promise<Record<string, number>> {
  return withClient(ownerConfig, async (c) => {
    const out: Record<string, number> = {};
    const users = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM app_user');
    out.app_user = users.rows[0]?.n ?? -1;
    for (const id of Object.values(SEED_IDS.tenants)) {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [id]);
      for (const t of [
        'tenant',
        'membership',
        'partner',
        'partner_identifier',
        'partner_group',
        'partner_group_member',
        'api_key',
      ]) {
        const { rows } = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`);
        out[`${id}.${t}`] = rows[0]?.n ?? -1;
      }
      await c.query('COMMIT');
    }
    return out;
  });
}

describe('WP-005 AC10 development seed', () => {
  it('WP-005 AC10 the seed runs twice without error or duplicates', async () => {
    await seed(owner.db);
    const first = await counts();
    const hashes = await withTenant(owner.db, SEED_IDS.tenants.acme, (tx) =>
      tx.select({ keyHash: apiKey.keyHash }).from(apiKey),
    );
    await seed(owner.db);
    expect(await counts()).toEqual(first);
    expect(
      await withTenant(owner.db, SEED_IDS.tenants.acme, (tx) =>
        tx.select({ keyHash: apiKey.keyHash }).from(apiKey),
      ),
    ).toEqual(hashes);

    const acme = SEED_IDS.tenants.acme;
    const globex = SEED_IDS.tenants.globex;
    expect(first).toMatchObject({
      app_user: 4,
      [`${acme}.tenant`]: 1,
      [`${acme}.membership`]: 4,
      [`${acme}.partner`]: 3,
      [`${acme}.partner_group`]: 1,
      [`${acme}.api_key`]: 1,
      [`${globex}.membership`]: 1,
      [`${globex}.partner`]: 3,
      [`${globex}.api_key`]: 1,
    });
  });

  it('WP-005 AC10 REQ-DB-001 withTenant(acme) sees only acme partners', async () => {
    await seed(owner.db);
    const rows = await withTenant(app.db, SEED_IDS.tenants.acme, (tx) =>
      tx.select({ id: partner.id, tenantId: partner.tenantId }).from(partner),
    );
    expect(rows.map((r) => r.id).sort()).toEqual(Object.values(SEED_IDS.partners.acme).sort());
    expect(new Set(rows.map((r) => r.tenantId))).toEqual(new Set([SEED_IDS.tenants.acme]));
  });

  it('WP-005 AC10 REQ-DB-001 the tenant setting ends with the transaction', async () => {
    await withTenant(app.db, SEED_IDS.tenants.acme, async () => undefined);
    const rows = await app.db.select().from(partner);
    expect(rows).toEqual([]);
  });

  it('WP-005 AC10 REQ-SEC-005 seeded API keys are salted hashes, unique per tenant', async () => {
    await seed(owner.db);
    const [acmeKey] = await withTenant(owner.db, SEED_IDS.tenants.acme, (tx) =>
      tx.select().from(apiKey),
    );
    const [globexKey] = await withTenant(owner.db, SEED_IDS.tenants.globex, (tx) =>
      tx.select().from(apiKey),
    );
    expect(acmeKey?.keyHash).toMatch(/^sha256\$/);
    expect(acmeKey?.keyHash).not.toBe(globexKey?.keyHash);
    expect(await verifyApiKey('not-the-key', acmeKey?.keyHash ?? '')).toBe(false);
  });
});

describe('WP-005 AC8 jsonb write helper on the database', () => {
  it('WP-005 AC8 REQ-DB-004 an invalid jsonb value throws SpurError and inserts nothing', async () => {
    await seed(owner.db);
    const acme = SEED_IDS.tenants.acme;
    const before = await withTenant(app.db, acme, (tx) =>
      tx.select({ n: sql<number>`count(*)::int` }).from(partner),
    );
    const write = withTenant(app.db, acme, async (tx) => {
      await insertValidated(tx, partner, {
        id: '01940000-0000-7000-8000-0000000fffff',
        tenantId: acme,
        code: 'BAD',
        name: 'Bad',
        isSelf: false,
        active: true,
        ackSlaMinutes: 60,
        attributes: { password: 'x' },
      });
    });
    await expect(write).rejects.toBeInstanceOf(SpurError);
    await expect(write).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    const after = await withTenant(app.db, acme, (tx) =>
      tx.select({ n: sql<number>`count(*)::int` }).from(partner),
    );
    expect(after).toEqual(before);
  });

  it('WP-005 AC8 REQ-DB-004 an invalid jsonb update throws SpurError and changes nothing', async () => {
    await seed(owner.db);
    const acme = SEED_IDS.tenants.acme;
    const update = withTenant(app.db, acme, (tx) =>
      updateValidated(
        tx,
        tenant,
        { settings: { retention: { payloadDays: 0 } } },
        eq(tenant.id, acme),
      ),
    );
    await expect(update).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    const [row] = await withTenant(app.db, acme, (tx) => tx.select().from(tenant));
    expect(row?.settings).toEqual({});
  });

  it('WP-005 AC8 REQ-DB-004 a valid jsonb value is written', async () => {
    await seed(owner.db);
    const acme = SEED_IDS.tenants.acme;
    await withTenant(app.db, acme, (tx) =>
      updateValidated(
        tx,
        tenant,
        { settings: { retention: { payloadDays: 30 } } },
        eq(tenant.id, acme),
      ),
    );
    const [row] = await withTenant(app.db, acme, (tx) => tx.select().from(tenant));
    expect(row?.settings).toEqual({ retention: { payloadDays: 30 } });
  });
});
