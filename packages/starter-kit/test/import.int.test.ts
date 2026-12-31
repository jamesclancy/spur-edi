import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
} from '@spur/adapters-local';
import { createChannelRegistry, registerLocaldirChannel } from '@spur/channels';
import {
  createBundlesRepository,
  createDbClient,
  type DbClient,
  DEMO_IDS,
  seed,
  seedDemoRoute,
  withTenant,
} from '@spur/db';
import { tenant } from '@spur/db/schema';
import { createChannelSettingsRegistry, readBundleArchive } from '@spur/domain';
import type { LogSink } from '@spur/engine';
import type { Clock } from '@spur/ports';
import { demoRouteInput, startLocalWorker } from '@spur/worker/local';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
// The import the Config bundles screen and `spur config push` run (WP-522, WP-720).
import { inlineImportRunner } from '../../../apps/api/src/sources/bundle-import-runner.ts';
import {
  type BundlesDeps,
  databaseBundlesSource,
  executeImport,
} from '../../../apps/api/src/sources/bundles.ts';
// A migrated database on the Testcontainers PostgreSQL of packages/db (vitest.int.config.ts).
import type {} from '../../db/test/global-setup.ts';
import { migratedDatabase, type TestDatabase } from '../../db/test/helpers.ts';
import { buildStarterKit, kitContent } from '../src/index.ts';

// WP-909 AC1 to AC3: the kit bundle previewed and applied into an empty tenant through the
// existing preview and apply flow, against Testcontainers PostgreSQL as spur_app (row-level
// security applies); then each sample file dropped into its `localdir` inbound folder of the local
// worker (`pnpm dev:lite`: memory adapters, the snapshot compiled from PostgreSQL) gives its
// expected output. A second preview into the tenant holding the dev seed deletes and changes
// nothing of it.

const PACKAGE = fileURLToPath(new URL('../', import.meta.url));
const clock = { now: () => new Date() };
const silentLog: LogSink = { info() {}, warn() {}, error() {} };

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
  await seed(owner.db);
});
afterAll(async () => {
  await owner?.close();
  await app?.close();
});

/** A new tenant with no configuration. */
async function emptyTenant(): Promise<string> {
  const id = randomUUID();
  await withTenant(owner.db, id, (tx) =>
    tx.insert(tenant).values({
      id,
      slug: `kit-${id.slice(0, 8)}`,
      name: 'Starter kit target',
      settings: {},
      createdAt: new Date(),
    }),
  );
  return id;
}

/** The bundles source of `tenantId`, with the import awaited and localdir settings checked. */
function bundlesFor(tenantId: string) {
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registerLocaldirChannel(registry);
  const blobs = new MemoryBlobStore({ clock });
  const deps: BundlesDeps = {
    db: app.db,
    bundles: createBundlesRepository(),
    blobs,
    clock,
    snapshots: new MemoryConfigSnapshots(),
    tracking: createMemoryTrackingStore({ clock }),
    sourceEnv: 'test',
    registry,
  };
  const runner = inlineImportRunner((job) => executeImport(deps, job), { wait: true });
  const source = databaseBundlesSource({ ...deps, runner }, tenantId);
  /** Stages `bytes` as a config bundle upload of the tenant (Q-073). */
  const stage = async (bytes: Uint8Array): Promise<string> => {
    const uploadId = randomUUID();
    const key = `t/${tenantId}/uploads/config_bundle/${uploadId}`;
    await blobs.put(key, bytes, { tenantId, artifactId: uploadId, contentType: 'application/zip' });
    return key;
  };
  return { source, stage };
}

/** Every code of the kit, by entity type, as the preview names them. */
function kitCodes(): Set<string> {
  const content = kitContent();
  const codes = new Set<string>();
  for (const list of Object.values(content)) for (const e of list) codes.add(e.code);
  return codes;
}

/** The sample files: route folder, file name. */
const SAMPLES: [string, string][] = [
  ['csv-to-json', 'kit-orders.csv'],
  ['json-to-xml', 'kit-order.json'],
  ['json-to-x12', 'kit-order-south.json'],
  ['fixed-to-csv', 'kit-order.txt'],
  ['xml-passthrough', 'kit-order.xml'],
  ['x12-to-json', 'kit-north.x12'],
  ['x12-to-json', 'kit-south.x12'],
];

/** 2026-12-31T12:00:00Z when the worker starts, then moving with the wall clock. */
function fixedStartClock(): Clock {
  const offset = Date.parse('2026-12-31T12:00:00.000Z') - Date.now();
  return { now: () => new Date(Date.now() + offset) };
}

const ROUTE_FOLDERS = [...new Set(SAMPLES.map(([folder]) => folder))];

async function filesIn(folder: string): Promise<string[]> {
  return (await readdir(folder)).filter((n) => !n.startsWith('.')).sort();
}

async function waitFor<T>(probe: () => Promise<T | undefined>, timeoutMs = 60_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('WP-909 the starter kit imported and run on the local stack', () => {
  it('WP-909 AC1 AC2 REQ-PRT-010 into an empty tenant: only creates, apply succeeds, every sample gives its expected output', async () => {
    const target = await emptyTenant();
    const root = await mkdtemp(join(tmpdir(), 'spur-kit-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const bytes = buildStarterKit({ folderRoot: join(root, 'kit') }).bytes;
    expect(readBundleArchive(bytes).ok).toBe(true);
    const { source, stage } = bundlesFor(target);
    const key = await stage(bytes);

    // AC1: the preview lists only creates, every kit code among them, and no ambiguity.
    const preview = await source.previewImport(key);
    if ('invalid' in preview) throw new Error(`${preview.code ?? ''} ${preview.invalid}`);
    const actions = new Set(preview.changes.map((c) => c.action));
    expect(actions).toEqual(new Set(['create']));
    const created = new Set(preview.changes.map((c) => c.code));
    for (const code of kitCodes()) expect(created, code).toContain(code);

    const applied = await source.applyImport(key, preview.diffHash, randomUUID(), async () => {});
    if (!('run' in applied)) throw new Error(JSON.stringify(applied));
    expect(applied.run.status).toBe('ok');
    // The guide's promise: importing the kit again changes nothing.
    const again = await source.previewImport(await stage(bytes));
    if ('invalid' in again) throw new Error(again.invalid);
    expect(again.changes).toEqual([]);

    // AC2: the local worker, its snapshot compiled from the imported rows. REQ-PRT-010 too:
    // KS-5002.json holds KIT-SOUTH's item mapped through KIT-ITEMS, so the partner rule beat the
    // group rule that KN-5001.json from KIT-NORTH used, and KS-6001.x12 shows the receiver rule for
    // KIT-SOUTH beating the catch-all JSON rule. The clock starts at a fixed instant and moves
    // with the wall clock, so the X12 envelope's dates and times (minute precision) are fixed; the
    // control numbers start at 1 in the fresh tracking store.
    const worker = await startLocalWorker(
      {
        SPUR_RUNTIME: 'memory',
        SPUR_DATABASE_URL: appUrl(database.app),
        SPUR_BLOB_DIR: join(root, 'blobs'),
        SPUR_WORKER_TENANTS: target,
        SPUR_WATCH_STABLE_MS: '50',
        SPUR_WATCH_RESCAN_MS: '200',
        SPUR_QUEUE_POLL_MS: '5',
        SPUR_QUEUE_VISIBILITY_SECONDS: '1',
      },
      { log: silentLog, metrics: () => {}, clock: fixedStartClock() },
    );
    onTestFinished(() => worker.stop());
    expect(worker.sources.channels).toHaveLength(ROUTE_FOLDERS.length);

    for (const [folder, name] of SAMPLES) {
      // Written aside and renamed in, as a partner's upload would land.
      const temp = join(root, `${name}.part`);
      await writeFile(temp, await readFile(join(PACKAGE, 'samples', folder, name)));
      await rename(temp, join(root, 'kit', folder, 'in', name));
    }
    for (const folder of ROUTE_FOLDERS) {
      const expectedDir = join(PACKAGE, 'expected', folder);
      const want = await filesIn(expectedDir);
      const out = join(root, 'kit', folder, 'out');
      const got = await waitFor(async () => {
        const names = await filesIn(out).catch(() => []);
        return names.length >= want.length ? names : undefined;
      });
      expect(got, folder).toEqual(want);
      for (const name of want) {
        const delivered = await readFile(join(out, name), 'utf8');
        expect(delivered, `${folder}/${name}`).toBe(
          await readFile(join(expectedDir, name), 'utf8'),
        );
      }
    }
  });

  it('WP-909 AC3 into the tenant holding the dev seed: no deletes, no change to any seed item', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spur-kit-seed-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await seedDemoRoute(app.db, await demoRouteInput(root));
    const { source, stage } = bundlesFor(DEMO_IDS.tenant);
    const preview = await source.previewImport(await stage(buildStarterKit().bytes));
    if ('invalid' in preview) throw new Error(`${preview.code ?? ''} ${preview.invalid}`);
    expect(preview.changes.filter((c) => c.action !== 'create')).toEqual([]);
    // Every change names a kit entity (or one of its test cases), never a seed item.
    const codes = kitCodes();
    const foreign = preview.changes.filter(
      (c) => !codes.has(c.code) && !codes.has(c.code.split('/')[0] ?? ''),
    );
    expect(foreign).toEqual([]);
  });
});
