import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { channel, codeListEntry, mapping, route, translationRule } from '../schema/index.ts';
import { createDbClient, type DbClient } from '../src/client.ts';
import { DEMO_IDS, seedDemoRoute } from '../src/dev-seed.ts';
import { seed } from '../src/seed.ts';
import { withTenant } from '../src/tenant.ts';
import { demoInput } from './dev-seed-input.ts';
import { migratedDatabase } from './helpers.ts';

let owner: DbClient;
let app: DbClient;

const config = (c: {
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
  owner = createDbClient(config(db.owner));
  app = createDbClient(config(db.app));
  await seed(owner.db);
});
afterAll(async () => {
  await owner?.close();
  await app?.close();
});

const snapshot = () =>
  withTenant(app.db, DEMO_IDS.tenant, async (tx) => ({
    channels: await tx.select().from(channel),
    routes: await tx.select().from(route),
    rules: await tx.select().from(translationRule),
    mappings: await tx.select().from(mapping),
    entries: (await tx.select().from(codeListEntry)).length,
  }));

describe('WP-310 development seed: demo route', () => {
  it('WP-310 seeds the demo route as spur_app, twice without duplicates, and updates the folders', async () => {
    await seedDemoRoute(app.db, demoInput('/a'));
    const first = await snapshot();
    expect(first.routes.map((r) => r.code)).toEqual(['DEMO-ORDERS']);
    expect(first.mappings[0]?.currentVersionId).toBe(DEMO_IDS.mappingVersion);
    expect(first.rules).toHaveLength(1);
    expect(first.entries).toBeGreaterThan(0);

    await seedDemoRoute(app.db, demoInput('/b'));
    const second = await snapshot();
    expect(second.routes).toEqual(first.routes);
    expect(second.entries).toBe(first.entries);
    const byCode = [...second.channels].sort((a, b) => a.code.localeCompare(b.code));
    expect(byCode.map((c) => c.settings)).toEqual([
      { folder: '/b/inbound', postAction: 'delete' },
      { folder: '/b/outbound' },
    ]);
  });
});
