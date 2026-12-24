import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TestClock } from '@spur/adapters-local';
import { compileTenantConfig } from '@spur/config-compiler';
import { createDbClient, type DbClient, DEMO_IDS, seed, seedDemoRoute } from '@spur/db';
import type { CompiledConfig } from '@spur/ports';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
// A migrated database on the Testcontainers PostgreSQL of packages/db (vitest.int.config.ts).
import type {} from '../../../../packages/db/test/global-setup.ts';
import { migratedDatabase, type TestDatabase } from '../../../../packages/db/test/helpers.ts';
import { demoConfig, startLocalWorker } from '../../src/local/index.ts';
import {
  demoSetup,
  dropSample,
  finishedRun,
  indexedInboundFiles,
  lineage,
  outboundFiles,
  silentLog,
  TENANT,
  waitFor,
} from '../local/support.ts';

// WP-310: the dev seed as `pnpm dev` and `pnpm dev:lite` run it. The rows `seedDemoRoute` writes to
// PostgreSQL, compiled by `compileTenantConfig` as spur_app (row-level security applies), are the
// snapshot `demoConfig` builds in memory for the other tests, and the worker runs on them.

let database: TestDatabase;
let owner: DbClient;
let app: DbClient;

const clientConfig = (c: TestDatabase['app']) => ({
  host: c.host,
  port: c.port,
  database: c.database,
  user: c.user,
  password: c.password,
});

const appUrl = (c: TestDatabase['app']) =>
  `postgres://${c.user}:${encodeURIComponent(String(c.password))}@${c.host}:${c.port}/${c.database}`;

beforeAll(async () => {
  database = await migratedDatabase();
  owner = createDbClient(clientConfig(database.owner));
  app = createDbClient(clientConfig(database.app));
  // `pnpm dev`: migrate, the WP-005 seed as owner, then the dev seed as spur_app.
  await seed(owner.db);
});
afterAll(async () => {
  await owner?.close();
  await app?.close();
});

/** The snapshot without what differs per build. */
const content = ({ version, builtAt, checksum, ...rest }: CompiledConfig) => rest;

describe('WP-310 dev seed through PostgreSQL', () => {
  it('AC1 AC2 the seeded rows compile through compileTenantConfig into the demoConfig snapshot', async () => {
    const setup = await demoSetup();
    await seedDemoRoute(app.db, setup.input);
    const clock = new TestClock('2026-12-23T12:00:00.000Z');
    const compiled = await compileTenantConfig(app.db, DEMO_IDS.tenant, clock);
    const expected = demoConfig(setup.input, clock);

    // The parts the demo flow relies on, for a readable failure first.
    expect(compiled.routes.map((r) => r.code)).toEqual(expected.routes.map((r) => r.code));
    expect(compiled.channels).toEqual(expected.channels);
    expect(compiled.translationRules).toEqual(expected.translationRules);
    expect(compiled.mappingBundles).toEqual(expected.mappingBundles);
    expect(compiled.codeLists).toEqual(expected.codeLists);
    expect(content(compiled)).toEqual(content(expected));
  });

  it('AC2 section 4 dev:lite: the worker compiles the seeded snapshot from SPUR_DATABASE_URL and processes a dropped file', async () => {
    const setup = await demoSetup({ SPUR_DATABASE_URL: appUrl(database.app) });
    await seedDemoRoute(app.db, setup.input);
    // No publishSnapshots override: the `dev:lite` default compiles each tenant from the database.
    const worker = await startLocalWorker(setup.env, { log: silentLog, metrics: () => {} });
    onTestFinished(() => worker.stop());
    const { tracking, search } = worker.runtime.adapters;
    expect(worker.sources.channels).toEqual([`${TENANT}/${DEMO_IDS.channels.in}`]);

    await dropSample(setup);
    const [name] = await waitFor(async () => {
      const files = await outboundFiles(setup);
      return files.length > 0 ? files : undefined;
    });
    const written = JSON.parse(await readFile(join(setup.folders.outbound, name ?? ''), 'utf8'));
    expect(written).toMatchObject({ header: { orderNumber: 'PO-DEMO-1' } });

    const [indexed] = await waitFor(async () => {
      const found = await indexedInboundFiles(search);
      return found.length > 0 ? found : undefined;
    });
    const file = await tracking.getArtifact(TENANT, indexed?.id ?? '');
    if (file === null) throw new Error('no inbound file');
    const run = await finishedRun(tracking, file.runId);
    expect(run).toMatchObject({ status: 'ok', counts: { pending: 0, ok: 4, error: 0 } });
    expect(await lineage(tracking, file.id)).toHaveLength(3);
  });
});
