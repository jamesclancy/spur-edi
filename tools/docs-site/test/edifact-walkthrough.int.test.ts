import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
} from '@spur/adapters-local';
import { createChannelRegistry, registerLocaldirChannel } from '@spur/channels';
import {
  createBundlesRepository,
  createDbClient,
  createGrammarsRepository,
  type DbClient,
  DEMO_IDS,
  seed,
  seedDemoRoute,
  tenantSeed,
  withTenant,
} from '@spur/db';
import {
  type BundleContent,
  buildBundleArchive,
  createChannelSettingsRegistry,
  readBundleArchive,
} from '@spur/domain';
import type { LogSink } from '@spur/engine';
import type { Clock } from '@spur/ports';
import { SDK_VERSION } from '@spur/script-runtime';
import { demoRouteInput, startLocalWorker } from '@spur/worker/local';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
// The import the Config bundles screen and `spur config push` run (WP-522, WP-720), and the grammar
// source whose publish the grammar editor's Publish calls (WP-516).
import { inlineImportRunner } from '../../../apps/api/src/sources/bundle-import-runner.ts';
import {
  type BundlesDeps,
  databaseBundlesSource,
  executeImport,
} from '../../../apps/api/src/sources/bundles.ts';
import { configPublisher } from '../../../apps/api/src/sources/config-shared.ts';
import { databaseGrammarsSource } from '../../../apps/api/src/sources/grammars.ts';
// A migrated database on the Testcontainers PostgreSQL of packages/db (vitest.int.config.ts).
import type {} from '../../../packages/db/test/global-setup.ts';
import { migratedDatabase, type TestDatabase } from '../../../packages/db/test/helpers.ts';
import { section } from './guide-sources.ts';
import {
  blocks,
  commandLine,
  fieldTable,
  GRAMMARS_DIR,
  readPage,
  runImport,
  runNodeLine,
  writeInventedDownload,
} from './walkthrough.ts';

// WP-919 AC1: the UN/EDIFACT walkthrough of docs/guide/grammars/edifact.md, step by step, over the
// importer's invented test directory (ZZTEST, Q-1095). Step 1 generates the pack with the page's
// command; step 2 writes the page's bundle, previews and applies it into tenant acme through the
// real bundle import (as `spur config diff` and `push` do) and publishes the draft as the grammar
// editor does; step 3 adds the partner, channels, mapping, rule and route with the values of the
// page's tables (in a bundle, standing in for the console forms), drops the test case's message
// into the inbound folder of the local worker (`pnpm dev:lite`) and compares the delivered file
// with the output the page prints. SPEC-Q-1214 (answered): the bundle script is the command-line path
// until a `spur grammar import-pack` command replaces it.

const edifact = readPage('edifact.md');
const clock = { now: () => new Date() };
const silentLog: LogSink = { info() {}, warn() {}, error() {} };
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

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

const TENANT = DEMO_IDS.tenant;
/** One snapshot store for the import and the publish: both publish the tenant's next version. */
const snapshots = new MemoryConfigSnapshots();

/** The bundles source of tenant acme, with the import awaited and localdir settings checked. */
function bundles() {
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  registerLocaldirChannel(registry);
  const blobs = new MemoryBlobStore({ clock });
  const deps: BundlesDeps = {
    db: app.db,
    bundles: createBundlesRepository(),
    blobs,
    clock,
    snapshots,
    tracking: createMemoryTrackingStore({ clock }),
    sourceEnv: 'test',
    registry,
  };
  const runner = inlineImportRunner((job) => executeImport(deps, job), { wait: true });
  const source = databaseBundlesSource({ ...deps, runner }, TENANT);
  /** Previews and applies `bytes`; returns the preview's changes. */
  const apply = async (bytes: Uint8Array) => {
    const uploadId = randomUUID();
    const key = `t/${TENANT}/uploads/config_bundle/${uploadId}`;
    await blobs.put(key, bytes, {
      tenantId: TENANT,
      artifactId: uploadId,
      contentType: 'application/zip',
    });
    const preview = await source.previewImport(key);
    if ('invalid' in preview) throw new Error(`${preview.code ?? ''} ${preview.invalid}`);
    const applied = await source.applyImport(key, preview.diffHash, randomUUID(), async () => {});
    if (!('run' in applied)) throw new Error(JSON.stringify(applied));
    expect(applied.run.status).toBe('ok');
    return preview.changes;
  };
  return { apply };
}

/** The grammar editor's Publish on the tenant's draft of `messageType`. */
async function publishDraft(messageType: string) {
  const grammars = createGrammarsRepository();
  const row = await withTenant(app.db, TENANT, (tx) =>
    grammars.draftOf(tx, 'edifact', messageType),
  );
  if (row === null) throw new Error(`no draft of ${messageType}`);
  const source = databaseGrammarsSource(
    {
      db: app.db,
      grammars,
      blobs: new MemoryBlobStore({ clock }),
      clock,
      publisher: configPublisher({ db: app.db, snapshots, clock }),
      codeLists: async () => [],
    },
    TENANT,
  );
  return source.publish(row.id, async () => {});
}

const table = (heading: string, at = 0) => {
  const tokens = section(edifact, heading);
  const tables = tokens.filter((t) => t.type === 'table');
  const chosen = tables[at];
  if (chosen === undefined) throw new Error(`"${heading}": no table ${at}`);
  return fieldTable([chosen]);
};
const need = (t: Map<string, string>, field: string): string => {
  const value = t.get(field);
  if (value === undefined) throw new Error(`no field ${field}`);
  return value;
};

/** Step 3 as the page's tables say, as bundle content; `{demo}` is the demo folder. */
async function step3Content(demo: string): Promise<BundleContent> {
  const partner = table('Add the partner');
  const channelOf = (t: Map<string, string>) => {
    const settings: Record<string, unknown> = {
      folder: need(t, 'Folder').replace('{demo}', demo),
    };
    if (t.has('Post action')) settings.postAction = need(t, 'Post action');
    if (t.has('Min age seconds')) settings.minAgeSeconds = Number(need(t, 'Min age seconds'));
    return {
      active: true,
      archive: false,
      code: need(t, 'Code'),
      direction: need(t, 'Direction').toLowerCase(),
      filenameTemplate: t.get('Filename template') ?? null,
      name: need(t, 'Name'),
      scheduleCron: null,
      settings,
      timezone: 'UTC',
      type: need(t, 'Type'),
    };
  };
  const inbound = channelOf(table('Add the channels', 0));
  const outbound = channelOf(table('Add the channels', 1));
  const map = table('Add the mapping');
  const rule = table('Add the translation rule');
  const route = table('Create the route');
  const caseDir = join(GRAMMARS_DIR, 'widget-mapping/cases/widgetco');
  const source = await readFile(join(GRAMMARS_DIR, 'widget-mapping/mapping.ts'), 'utf8');
  const file = (name: string) => readFile(join(caseDir, name));
  const lower = (v: string) => v.toLowerCase();
  return {
    partners: [
      {
        ackSlaMinutes: null,
        active: true,
        attributes: {},
        code: need(partner, 'Code'),
        identifiers: [
          {
            qualifier: need(partner, 'Qualifier'),
            standard: need(partner, 'Standard'),
            value: need(partner, 'Value'),
          },
        ],
        isSelf: false,
        name: need(partner, 'Name'),
      },
    ],
    partnerGroups: [],
    envelopeProfiles: [],
    channels: [inbound, outbound].sort((a, b) => (a.code < b.code ? -1 : 1)),
    routes: [
      {
        active: true,
        code: need(route, 'Code'),
        inbound: [
          {
            channel: need(route, 'Inbound channel'),
            editype: lower(need(route, 'Inbound editype')),
            fixedFromPartner: null,
            fixedToPartner: null,
            messageType: null,
            seq: 1,
            unknownPartnerPolicy: 'error',
          },
        ],
        mode: 'translate',
        name: need(route, 'Name'),
        outbound: [
          {
            channel: need(route, 'Outbound channel'),
            editype: null,
            envelopeProfile: null,
            mergePolicy: { kind: 'none' },
            messageType: null,
            seq: 1,
            testIndicator: null,
            toGroup: null,
            toPartner: null,
          },
        ],
        settings: {},
      },
    ],
    rules: [
      {
        active: true,
        alt: '',
        code: `${lower(need(rule, 'From editype'))}/${need(rule, 'From message type')}//${need(rule, 'From partner')}/*/*/*`,
        fromEditype: lower(need(rule, 'From editype')),
        fromGroup: null,
        fromMessageType: need(rule, 'From message type'),
        fromPartner: need(rule, 'From partner'),
        mapping: need(rule, 'Mapping'),
        pinnedVersion: null,
        priority: 0,
        toGroup: null,
        toPartner: null,
      },
    ],
    grammars: [],
    mappings: [
      {
        code: need(map, 'Code'),
        currentVersion: 1,
        fromEditype: lower(need(map, 'From editype')),
        fromMessageType: need(map, 'From message type'),
        name: need(map, 'Name'),
        testCases: [
          {
            ctxFixture: JSON.parse((await file('ctx.json')).toString('utf8')),
            expected: (await file('expected.json')).toString('base64'),
            input: (await file('input.edi')).toString('base64'),
            name: 'widgetco',
          },
        ],
        toEditype: lower(need(map, 'To editype')),
        toMessageType: need(map, 'To message type'),
        versions: [
          {
            compiledJs: null,
            notes: 'Walkthrough',
            sdkVersion: SDK_VERSION,
            source,
            sourceHash: sha256(source),
            sourceMap: null,
            version: 1,
          },
        ],
      },
    ],
    codeLists: [],
  };
}

/** The page's clock for the run: the test case's `now`, moving with the wall clock. */
function fixedStartClock(iso: string): Clock {
  const offset = Date.parse(iso) - Date.now();
  return { now: () => new Date(Date.now() + offset) };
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

describe('WP-919 the UN/EDIFACT walkthrough on the local stack', () => {
  it('WP-919 AC1 REQ-GRM-011 REQ-GRM-021 REQ-CL-002 from the invented directory to the delivered JSON order, as the page prints it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'spur-walkthrough-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const demo = join(root, 'demo');
    await seedDemoRoute(app.db, await demoRouteInput(demo));

    // Step 1: the pack, with the page's command.
    const dirs = writeInventedDownload(root);
    const line = 'pnpm --filter @spur/edifact-importer run import -- --source';
    expect(runImport(commandLine(edifact, 'Generate a pack', line), dirs).status).toBe(0);

    // Step 2: the page's bundle, previewed and applied, then the draft published.
    const bundleLine = commandLine(edifact, 'Bring the grammar into a tenant', 'node docs/guide/');
    expect(runNodeLine(bundleLine, dirs, root).status).toBe(0);
    const bytes = await readFile(join(root, bundleLine.split(/\s+/).at(-1) as string));
    expect(readBundleArchive(bytes).ok).toBe(true);
    const { apply } = bundles();
    const changes = await apply(bytes);
    expect(changes.filter((c) => c.action === 'delete')).toEqual([]);
    expect(changes.find((c) => c.entityType === 'grammar')).toMatchObject({
      code: 'edifact/ZZTEST_D96A/1',
      action: 'create',
    });
    const lists = changes.filter((c) => c.entityType === 'codeList');
    expect(lists.length).toBeGreaterThan(0);
    // A list the tenant has (the dev seed holds one of them) is updated; the others are created.
    for (const list of lists) expect(['create', 'update']).toContain(list.action);
    const published = await publishDraft('ZZTEST_D96A');
    expect(published).toMatchObject({ ok: { status: 'published', version: 1 } });

    // Step 3: the page's partner, channels, mapping, rule and route.
    const self = tenantSeed('acme').identifiers.find(
      (i) => i.partnerId === tenantSeed('acme').partners.find((p) => p.isSelf)?.id,
    );
    const receiver = edifact.match(/the receiver, `(\d+)` with qualifier `(\w+)`/);
    expect(receiver?.slice(1)).toEqual([self?.value, self?.qualifier]);
    const config = buildBundleArchive(await step3Content(demo), {
      bundleId: randomUUID(),
      sourceTenant: 'walkthrough',
      sourceEnv: 'test',
      exportedAt: new Date().toISOString(),
      scope: 'selected',
    });
    const created = await apply(config.bytes);
    expect(new Set(created.map((c) => c.action))).toEqual(new Set(['create']));

    const ctx = JSON.parse(
      await readFile(join(GRAMMARS_DIR, 'widget-mapping/cases/widgetco/ctx.json'), 'utf8'),
    ) as { now: string };
    const worker = await startLocalWorker(
      {
        SPUR_RUNTIME: 'memory',
        SPUR_DATABASE_URL: appUrl(database.app),
        SPUR_BLOB_DIR: join(root, 'blobs'),
        SPUR_WORKER_TENANTS: TENANT,
        SPUR_WATCH_STABLE_MS: '50',
        SPUR_WATCH_RESCAN_MS: '200',
        SPUR_QUEUE_POLL_MS: '5',
        SPUR_QUEUE_VISIBILITY_SECONDS: '1',
      },
      { log: silentLog, metrics: () => {}, clock: fixedStartClock(ctx.now) },
    );
    onTestFinished(() => worker.stop());

    // Drop the test case's message, written aside and renamed in as an upload lands.
    const input = await readFile(join(GRAMMARS_DIR, 'widget-mapping/cases/widgetco/input.edi'));
    const temp = join(root, 'input.edi.part');
    await writeFile(temp, input);
    await rename(temp, join(demo, 'widgets/in/input.edi'));
    const out = join(demo, 'widgets/out');
    const delivered = /writes `([^`]+)` into/.exec(edifact)?.[1] as string;
    const names = await waitFor(async () => {
      const found = await readdir(out).catch(() => [] as string[]);
      return found.includes(delivered) ? found : undefined;
    });
    expect(names).toEqual([delivered]);
    const content = await readFile(join(out, delivered), 'utf8');
    const printed = blocks(edifact, 'Step 7: drop a message and follow it', 'json')[0];
    expect(content).toBe(printed);
    const expected = await readFile(
      join(GRAMMARS_DIR, 'widget-mapping/cases/widgetco/expected.json'),
    );
    expect(JSON.parse(content)).toEqual(JSON.parse(expected.toString('utf8')));
  });
});
