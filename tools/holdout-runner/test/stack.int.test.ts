import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SystemClock } from '@spur/adapters-local';
import { startLocalServer } from '@spur/api/src/node-adapter.ts';
import { buildApi } from '@spur/api/src/wiring.ts';
import { compileTenantConfig } from '@spur/config-compiler';
import {
  createDbClient,
  type DbClient,
  DEMO_CODE_LISTS,
  DEMO_IDS,
  generateApiKeyFor,
  hashApiKey,
  insertValidated,
  SEED_IDS,
  seed,
  seedDemoRoute,
  withTenant,
} from '@spur/db';
import {
  apiKey,
  channel,
  codeList,
  codeListEntry,
  envelopeProfile,
  grammar,
  partner,
  partnerIdentifier,
  route,
  routeInbound,
  routeOutbound,
} from '@spur/db/schema';
import type { LogSink } from '@spur/engine';
import { buildLocalRuntime, demoRouteInput, type LocalRuntime } from '@spur/worker/local';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type {} from '../../../packages/channels/test/ftp-global-setup.ts';
import type {} from '../../../packages/db/test/global-setup.ts';
import { migratedDatabase, type TestDatabase } from '../../../packages/db/test/helpers.ts';
import { main } from '../src/cli.ts';
import { folderArchiveStore } from '../src/local/archives.ts';
import { createLocalTarget, createScenarioTenant } from '../src/local/target.ts';
import { defaultTwinDrivers, mailTwinDrivers } from '../src/local/twins/index.ts';
import { createMailboxDriver } from '../src/local/twins/mailbox.ts';
import { createSmtpDriver } from '../src/local/twins/smtp.ts';
import { localWorkerStarter } from '../src/local/worker.ts';
import type { ArtifactView, Target } from '../src/target.ts';
import { tempRoot } from './helpers.ts';

// WP-314 AC1, AC4 to AC6: the synthetic set of test/fixtures/synthetic (the dev seed's demo route:
// the sample grammars and the section 10 mapping, exported as a WP-522 bundle) run by the CLI
// against the local stack: the API on a random port and the WP-310 worker, both in this process
// on one memory adapter set (`pnpm dev:lite`), with PostgreSQL from Testcontainers.

const silent: LogSink = { info() {}, warn() {}, error() {} };

/**
 * A log sink that keeps each line's event name and its codes and counts only (never a string
 * field outside SAFE_FIELDS, so no path, host or payload), shown when a test fails.
 */
const SAFE_FIELDS = new Set(['errorCode', 'reason', 'code', 'status', 'failure', 'channelType']);
function recordingLog(): LogSink & { lines: string[] } {
  const lines: string[] = [];
  const keep = (value: unknown): unknown => {
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.entries(value).flatMap(([k, v]) => {
          if (typeof v === 'string') return SAFE_FIELDS.has(k) ? [[k, v]] : [];
          const kept = keep(v);
          return kept === undefined ? [] : [[k, kept]];
        }),
      );
    }
    return undefined;
  };
  const record = (level: string) => (message: string, data?: Record<string, unknown>) => {
    lines.push(`${level} ${message} ${JSON.stringify(keep(data ?? {}))}`);
  };
  return { lines, info: record('info'), warn: record('warn'), error: record('error') };
}
const FIXTURES = new URL('./fixtures/synthetic/', import.meta.url);
const FIXTURES_2 = new URL('./fixtures/synthetic-2/', import.meta.url);

let database: TestDatabase;
let owner: DbClient;
let app: DbClient;
let runtime: LocalRuntime;
let api: ReturnType<typeof buildApi>;
let apiServer: Server;
let blobServer: Server;
let apiUrl: string;
let demoRoot: string;
let env: Record<string, string>;

const url = (c: TestDatabase['app']) =>
  `postgres://${c.user}:${encodeURIComponent(String(c.password))}@${c.host}:${c.port}/${c.database}`;
const pgConfig = (c: TestDatabase['app']) => ({
  host: c.host,
  port: c.port,
  database: c.database,
  user: c.user,
  password: c.password,
});

/** Serves the presigned PUTs of the folder blob store (what the S3 server does under pnpm dev). */
async function startBlobServer(): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    const key = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname.slice(1));
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      runtime.adapters.blobs
        .put(key, Buffer.concat(chunks), {
          tenantId: key.split('/')[1] ?? '',
          artifactId: randomUUID(),
          contentType: 'application/zip',
        })
        .then(() => res.writeHead(200).end())
        .catch(() => res.writeHead(500).end());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** A GraphQL request as an admin of acme, the tenant of the demo route. */
async function asAcme<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const keyId = randomUUID();
  const key = generateApiKeyFor(keyId);
  await withTenant(owner.db, SEED_IDS.tenants.acme, (tx) =>
    tx.insert(apiKey).values({
      id: keyId,
      tenantId: SEED_IDS.tenants.acme,
      name: 'export',
      scopes: ['admin'],
      createdBy: SEED_IDS.users.admin,
      keyHash: hashApiKey(key),
    }),
  );
  const response = await fetch(apiUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await response.json()) as { data: T; errors?: unknown };
  if (body.errors !== undefined) throw new Error(`GraphQL errors: ${JSON.stringify(body.errors)}`);
  return body.data;
}

/** Exports acme's configuration (the demo route) through the API, as an admin would. */
async function exportDemoBundle(): Promise<Uint8Array> {
  const data = await asAcme<{ exportConfig: { bundle: { id: string } } }>(
    'mutation { exportConfig(scope: { all: true }) { bundle { id } errors { code } } }',
  );
  const id = data.exportConfig.bundle.id;
  const stream = await runtime.adapters.blobs.get(`t/${SEED_IDS.tenants.acme}/bundles/${id}.zip`);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

beforeAll(async () => {
  database = await migratedDatabase();
  owner = createDbClient(pgConfig(database.owner));
  app = createDbClient(pgConfig(database.app));
  await seed(owner.db);
  demoRoot = await mkdtemp(join(tmpdir(), 'spur-holdout-demo-'));
  // The demo route's localdir folders are the twins the bundle carries.
  await seedDemoRoute(app.db, await demoRouteInput(demoRoot));

  const blobs = await startBlobServer();
  blobServer = blobs.server;
  env = {
    SPUR_RUNTIME: 'memory',
    SPUR_DATABASE_URL: url(database.app),
    SPUR_BLOB_DIR: join(demoRoot, 'blobs'),
    SPUR_PRESIGN_BASE_URL: blobs.base,
    SPUR_WATCH_STABLE_MS: '50',
    SPUR_WATCH_RESCAN_MS: '200',
    SPUR_QUEUE_POLL_MS: '5',
    SPUR_QUEUE_VISIBILITY_SECONDS: '1',
  };
  runtime = await buildLocalRuntime('memory', env, { logger: silent });
  api = buildApi({ ...env, PORT: '0' }, silent, runtime.adapters);
  apiServer = await startLocalServer({ graphql: api.yoga, port: 0, host: '127.0.0.1' });
  apiUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}/graphql`;
});

afterAll(async () => {
  apiServer?.close();
  blobServer?.close();
  await api?.close();
  await runtime?.close();
  await owner?.close();
  await app?.close();
  if (demoRoot !== undefined) await rm(demoRoot, { recursive: true, force: true });
});

describe('WP-314 holdout runner on the local stack', () => {
  it('AC1 AC4 AC5 AC6 the synthetic set runs against the local stack and reports totals, rates and the G3 gate', async () => {
    const bundle = await exportDemoBundle();
    const root = await tempRoot();
    await cp(FIXTURES, root, { recursive: true });
    for (const name of ['orders-to-json', 'orders-artifacts', 'orders-never-sent']) {
      await writeFile(join(root, 'sets', 'A', name, 'bundle.zip'), bundle);
    }

    // Records what the runner does, per tenant, around the real local target.
    const events: string[] = [];
    const local = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: async (tenantId) => {
        events.push(`worker ${tenantId}`);
        return localWorkerStarter({ env, db: app.db, log: silent, runtime })(tenantId);
      },
    });
    const target: Target = {
      async open(setup) {
        const session = await local.open(setup);
        events.push(`open ${setup.name} ${session.tenantId}`);
        return {
          ...session,
          outboundChannels: session.outboundChannels,
          tenantId: session.tenantId,
          drop: async (channel, name, bytes) => {
            events.push(`drop ${session.tenantId} ${channel}`);
            await session.drop(channel, name, bytes);
          },
        };
      },
      close: () => local.close(),
    };

    const out: string[] = [];
    const reportFile = join(await tempRoot(), 'report.json');
    const code = await main(['run', '--scenarios', root, '--set', 'A', '--report', reportFile], {
      env: {},
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      target: async () => target,
    });
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    expect(report.sets[0]).toMatchObject({
      set: 'A',
      gate: 'G3',
      total: 3,
      passed: 2,
      failed: 1,
      critical: { total: 2, passed: 2 },
      passRate: 66.7,
      criticalPassRate: 100,
      meetsGate: false,
      failures: [
        {
          scenario: 'orders-never-sent',
          symptoms: ['expected outbound file 1 on channel demo-out not found within 5 s'],
        },
      ],
    });
    expect(code).toBe(1);
    expect(out.join('')).toContain('gate G3 (100% critical, 95% overall): not met');

    // AC6: three tenants, none of them acme, each configured (worker started on the applied
    // snapshot) before its first drop.
    const opened = events.filter((e) => e.startsWith('open')).map((e) => e.split(' ')[2] ?? '');
    expect(new Set(opened).size).toBe(3);
    expect(opened).not.toContain(DEMO_IDS.tenant);
    for (const tenant of opened) {
      const mine = events.filter((e) => e.includes(tenant)).map((e) => e.split(' ')[0]);
      expect(mine).toEqual(['worker', 'open', 'drop']);
    }
  });

  it('WP-314g AC3 REQ-ACK-004 tenant.settings.defaultAckSlaMinutes reaches the scenario tenant: a partner without its own deadline gets it', async () => {
    const bundle = await exportDemoBundle();
    const target = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: localWorkerStarter({ env, db: app.db, log: silent, runtime }),
    });
    const session = await target.open({
      name: 'ack deadline',
      bundle,
      secrets: {},
      channels: ['demo-in', 'demo-out'],
      tenantSettings: { defaultAckSlaMinutes: 90 },
    });
    try {
      // The deadline the deliver stage adds to the send time of a file the partner acknowledges
      // (CR-032): the compiled partner's, which falls back to the tenant default.
      const compiled = await compileTenantConfig(app.db, session.tenantId, new SystemClock());
      const partners = compiled.partners.filter((p) => !p.isSelf);
      expect(partners.length).toBeGreaterThan(0);
      for (const partner of partners) expect(partner.ackSlaMinutes).toBe(90);
    } finally {
      await session.close();
      await target.close();
    }
  });

  it('WP-314f AC3 AC4 AC5 a format 2 scenario waits, captures, substitutes and settles on localdir twins', async () => {
    const bundle = await exportDemoBundle();
    const root = await tempRoot();
    await cp(FIXTURES_2, root, { recursive: true });
    await writeFile(join(root, 'sets', 'A', 'orders-steps', 'bundle.zip'), bundle);
    const target = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: localWorkerStarter({ env, db: app.db, log: silent, runtime }),
    });
    const out: string[] = [];
    const reportFile = join(await tempRoot(), 'report.json');
    const code = await main(['run', '--scenarios', root, '--set', 'A', '--report', reportFile], {
      env: {},
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      target: async () => target,
    });
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    expect(report.sets[0]).toMatchObject({ total: 1, passed: 1, failures: [] });
    expect(code).toBe(0);
    // The captured order number is never printed.
    expect(out.join('')).not.toContain('PO-DEMO-1');
  });
});

// WP-314h AC1 to AC3, AC5 and AC6 on the demo route's localdir channels: events, archive copies,
// remote files after each post-action, runs and acknowledgement state `none`, as set B of
// test/fixtures/synthetic-observations. Archive copies are read from the memory runtime's blob
// folder, where its FolderBlobStore writes them.
const FIXTURES_OBSERVE = new URL('./fixtures/synthetic-observations/', import.meta.url);

/** Sets acme's demo inbound channel back on its localdir folder with `settings`. */
async function demoInLocaldir(settings: Record<string, unknown>, archive: boolean): Promise<void> {
  const inboundFolder = join(demoRoot, 'inbound');
  const data = await asAcme<{ upsertChannel: { errors: unknown[] } }>(
    `mutation HoldoutLocal($input: ChannelInput!) {
      upsertChannel(input: $input) { channel { id } errors { code field } }
    }`,
    {
      input: {
        id: DEMO_IDS.channels.in,
        code: 'demo-in',
        name: 'demo-in',
        direction: 'IN',
        type: 'localdir',
        settings: { folder: inboundFolder, ...settings },
        archive,
      },
    },
  );
  expect(data.upsertChannel.errors).toEqual([]);
}

describe('WP-314h observations on the localdir twins', () => {
  it('REQ-CH-002 REQ-CH-012 REQ-ACK-004 REQ-ACK-005 AC1 AC2 AC3 AC5 AC6 events, archives, remote files after delete, move and leave, runs and ackState none', async () => {
    const root = await tempRoot();
    await cp(new URL('sets/B/', FIXTURES_OBSERVE), join(root, 'sets', 'B'), { recursive: true });
    const scenarios: [string, Record<string, unknown>][] = [
      ['observe-delete', { postAction: 'delete' }],
      // The binding moves files into a prepared `{scenario}` folder (WP-314g), removed at the end.
      ['observe-move', { postAction: 'delete' }],
      ['observe-leave', { postAction: 'leave' }],
      ['observe-archive-twice', { postAction: 'delete' }],
    ];
    try {
      for (const [name, settings] of scenarios) {
        await demoInLocaldir(settings, true);
        await writeFile(join(root, 'sets', 'B', name, 'bundle.zip'), await exportDemoBundle());
      }
      // The prepared folder is absolute: the demo inbound folder is this run's temp folder.
      const moveManifest = join(root, 'sets', 'B', 'observe-move', 'scenario.json');
      const moveText = await readFile(moveManifest, 'utf8');
      await writeFile(moveManifest, moveText.replaceAll('DEMO_INBOUND', join(demoRoot, 'inbound')));
      const log = recordingLog();
      const target = createLocalTarget({
        apiUrl,
        db: app.db,
        startWorker: localWorkerStarter({ env, db: app.db, log, runtime }),
        archives: folderArchiveStore(join(demoRoot, 'blobs')),
      });
      const out: string[] = [];
      const reportFile = join(await tempRoot(), 'report.json');
      const code = await main(['run', '--scenarios', root, '--set', 'B', '--report', reportFile], {
        env: {},
        out: (t) => out.push(t),
        err: (t) => out.push(t),
        target: async () => target,
      });
      const report = JSON.parse(await readFile(reportFile, 'utf8'));
      if (report.sets[0]?.passed !== 3) {
        console.error(`worker log (${log.lines.length} lines):\n${log.lines.join('\n')}`);
        console.error(JSON.stringify(report.sets[0]?.failures));
      }
      // AC2: one archive copy, so count 2 fails; the other three pass.
      expect(report.sets[0]).toMatchObject({
        set: 'B',
        total: 4,
        passed: 3,
        failures: [
          {
            scenario: 'observe-archive-twice',
            symptoms: ['archive entry 1 on channel demo-in: expected 2 matches, got 1 within 8 s'],
          },
        ],
      });
      expect(code).toBe(1);
      // AC6: no event data value, archive key or remote path in the output.
      const printed = out.join('') + JSON.stringify(report);
      for (const leak of [demoRoot, '/archive/', 'PO-DEMO-1']) {
        expect(printed).not.toContain(leak);
      }
    } finally {
      await demoInLocaldir({ postAction: 'delete' }, false);
    }
    // The runner removed the prepared folder it made.
    expect((await readdir(join(demoRoot, 'inbound'))).filter((n) => n.startsWith('done-'))).toEqual(
      [],
    );
  });
});

// WP-314b AC1 and AC2: the demo route's channels moved onto the compose SFTP and FTP twins (the
// SFTP twin per file on a random port, the FTP twin once per run by the channels package's global
// setup), each inbound channel polled on its own cron schedule, run as set B of synthetic
// scenarios by the CLI. The runner drops on and reads from the twins through its drivers.

const SFTP_USER = 'spur';
const SFTP_PASSWORD = 'int-test-sftp-password';

/** The atmoz/sftp image pinned in docker/compose.yaml. */
function composeSftpImage(): string {
  const compose = readFileSync(new URL('../../../docker/compose.yaml', import.meta.url), 'utf8');
  const image = /^ {2}sftp:\n {4}image: (\S+)$/m.exec(compose)?.[1];
  if (image === undefined) throw new Error('docker/compose.yaml has no sftp image');
  return image;
}

/** Moves acme's demo channels onto a twin: the inbound one polled every second. */
async function moveDemoChannels(
  type: string,
  connection: Record<string, unknown>,
  paths: { in: string; out: string },
): Promise<void> {
  const upsert = `mutation HoldoutTwin($input: ChannelInput!) {
    upsertChannel(input: $input) { channel { id } errors { code field } }
  }`;
  for (const [id, code, direction, settings] of [
    [
      DEMO_IDS.channels.in,
      'demo-in',
      'IN',
      { ...connection, inboundPath: paths.in, minAgeSeconds: 0, postAction: 'delete' },
    ],
    [DEMO_IDS.channels.out, 'demo-out', 'OUT', { ...connection, outboundPath: paths.out }],
  ] as const) {
    const data = await asAcme<{ upsertChannel: { errors: unknown[] } }>(upsert, {
      input: {
        id,
        code,
        name: code,
        direction,
        type,
        settings,
        // node-cron's optional seconds field: a poll every second (Q-336: the bundle's schedule).
        ...(direction === 'IN' ? { scheduleCron: '* * * * * *' } : {}),
      },
    });
    expect(data.upsertChannel.errors).toEqual([]);
  }
}

describe('WP-314b holdout runner on the sftp, ftp and ftps twins', () => {
  let sftp: StartedTestContainer;
  let sftpHostKeys: string[];

  beforeAll(async () => {
    sftp = await new GenericContainer(composeSftpImage())
      .withCommand([`${SFTP_USER}:${SFTP_PASSWORD}:1001::upload`])
      .withExposedPorts(22)
      .withWaitStrategy(Wait.forLogMessage(/Server listening on/))
      .start();
    const prints = await sftp.exec([
      'sh',
      '-c',
      'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done',
    ]);
    sftpHostKeys = [...prints.output.matchAll(/SHA256:[A-Za-z0-9+/]{43}/g)].map((m) => m[0]);
  });

  afterAll(async () => {
    await sftp?.stop();
  });

  it('REQ-CH-002 AC1 AC2 synthetic sftp, ftp and explicit ftps scenarios pass: each drop is polled on its schedule and the outbound file is found and compared', async () => {
    const ftp = inject('ftpTwin');
    const root = await tempRoot();
    await cp(FIXTURES, root, { recursive: true });
    const twins: [string, string, Record<string, unknown>, string][] = [
      [
        'orders-sftp',
        'sftp',
        {
          host: sftp.getHost(),
          port: sftp.getMappedPort(22),
          username: SFTP_USER,
          hostKeys: sftpHostKeys,
        },
        SFTP_PASSWORD,
      ],
      [
        'orders-ftp',
        'ftp',
        { host: ftp.host, port: ftp.port, username: ftp.username },
        ftp.password,
      ],
      [
        'orders-ftps',
        'ftps',
        {
          host: ftp.host,
          port: ftp.port,
          username: ftp.username,
          tlsMode: 'explicit',
          caCertificate: ftp.certificatePem,
        },
        ftp.password,
      ],
    ];
    for (const [name, type, connection, password] of twins) {
      const base = type === 'sftp' ? '/upload' : `/${name}`;
      await moveDemoChannels(type, connection, { in: `${base}/in`, out: `${base}/out` });
      const folder = join(root, 'sets', 'B', name);
      await writeFile(join(folder, 'bundle.zip'), await exportDemoBundle());
      const manifestFile = join(folder, 'scenario.json');
      const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
      for (const secret of Object.values(manifest.secrets) as { password: string }[]) {
        secret.password = password;
      }
      await writeFile(manifestFile, JSON.stringify(manifest));
    }

    const log = recordingLog();
    const target = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: localWorkerStarter({ env, db: app.db, log, runtime }),
    });
    const out: string[] = [];
    const reportFile = join(await tempRoot(), 'report.json');
    const code = await main(['run', '--scenarios', root, '--set', 'B', '--report', reportFile], {
      env: {},
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      target: async () => target,
    });
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    if (report.sets[0]?.passed !== 3) {
      // Diagnostics for a failure on another machine: the worker's events, codes and counts only.
      console.error(`worker log (${log.lines.length} lines):\n${log.lines.join('\n')}`);
    }
    expect(report.sets[0]).toMatchObject({ set: 'B', total: 3, passed: 3, failures: [] });
    expect(code).toBe(0);
    // AC7: nothing of the twins' hosts, paths or secrets reaches the output.
    const printed = out.join('') + JSON.stringify(report);
    for (const leak of [SFTP_PASSWORD, ftp.password, '/upload', 'orders-ftps/in']) {
      expect(printed).not.toContain(leak);
    }
  });

  it('REQ-CH-005 REQ-CH-011 AC4 an sftp inbound channel with a wrong secret shows CHANNEL_AUTH failures, and the manual run of its route ends error', async () => {
    const root = await tempRoot();
    await cp(new URL('./fixtures/synthetic-auth/', import.meta.url), root, { recursive: true });
    await moveDemoChannels(
      'sftp',
      {
        host: sftp.getHost(),
        port: sftp.getMappedPort(22),
        username: SFTP_USER,
        hostKeys: sftpHostKeys,
      },
      { in: '/upload/auth-in', out: '/upload/auth-out' },
    );
    // SPEC-Q-545 point 1: a scheduled tick whose login fails writes no run, so the scenario runs the
    // route (trigger manual) and checks that run; SPEC-Q-546: the runner never logs in with the
    // wrong secret.
    const folder = join(root, 'sets', 'B', 'sftp-wrong-secret');
    await writeFile(join(folder, 'bundle.zip'), await exportDemoBundle());
    const manifestFile = join(folder, 'scenario.json');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    manifest.secrets['demo-in'].password = `${SFTP_PASSWORD}-wrong`;
    await writeFile(manifestFile, JSON.stringify(manifest));

    const log = recordingLog();
    const target = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: localWorkerStarter({ env, db: app.db, log, runtime }),
    });
    const out: string[] = [];
    const reportFile = join(await tempRoot(), 'report.json');
    const code = await main(['run', '--scenarios', root, '--set', 'B', '--report', reportFile], {
      env: {},
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      target: async () => target,
    });
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    if (report.sets[0]?.passed !== 1) {
      console.error(`worker log (${log.lines.length} lines):\n${log.lines.join('\n')}`);
      console.error(JSON.stringify(report.sets[0]?.failures));
    }
    expect(report.sets[0]).toMatchObject({ set: 'B', total: 1, passed: 1, failures: [] });
    expect(code).toBe(0);
    const printed = out.join('') + JSON.stringify(report);
    for (const leak of [SFTP_PASSWORD, '/upload']) {
      expect(printed).not.toContain(leak);
    }
  });
});

// WP-314g AC1: one bundle of the demo route on the SFTP twin, applied by two scenarios whose
// folders are bound to `/upload/{scenario}/...`: they run side by side, and both pass.
const FIXTURES_BINDINGS = new URL('./fixtures/synthetic-bindings/', import.meta.url);

describe('WP-314g channel bindings on the sftp twin', () => {
  let sftp: StartedTestContainer;
  let sftpHostKeys: string[];

  beforeAll(async () => {
    sftp = await new GenericContainer(composeSftpImage())
      .withCommand([`${SFTP_USER}:${SFTP_PASSWORD}:1001::upload`])
      .withExposedPorts(22)
      .withWaitStrategy(Wait.forLogMessage(/Server listening on/))
      .start();
    const prints = await sftp.exec([
      'sh',
      '-c',
      'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done',
    ]);
    sftpHostKeys = [...prints.output.matchAll(/SHA256:[A-Za-z0-9+/]{43}/g)].map((m) => m[0]);
  });

  afterAll(async () => {
    await sftp?.stop();
  });

  it('WP-314g AC1 AC2 two scenarios of one bundle bound to /upload/{scenario} run in parallel without waiting, both pass, and their folders are gone after', async () => {
    const connection = {
      host: sftp.getHost(),
      port: sftp.getMappedPort(22),
      username: SFTP_USER,
      hostKeys: sftpHostKeys,
    };
    // The bundle's own folders: shared by every scenario that does not bind them.
    await moveDemoChannels('sftp', connection, { in: '/upload/in', out: '/upload/out' });
    const bundle = await exportDemoBundle();
    const root = await tempRoot();
    await cp(FIXTURES_BINDINGS, root, { recursive: true });
    for (const name of ['bound-one', 'bound-two']) {
      const folder = join(root, 'sets', 'B', name);
      await writeFile(join(folder, 'bundle.zip'), bundle);
      const manifestFile = join(folder, 'scenario.json');
      const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
      for (const secret of Object.values(manifest.secrets) as { password: string }[]) {
        secret.password = SFTP_PASSWORD;
      }
      await writeFile(manifestFile, JSON.stringify(manifest));
    }

    const log = recordingLog();
    const spans: { start: number; end?: number }[] = [];
    const starter = localWorkerStarter({ env, db: app.db, log, runtime });
    const target = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: async (tenantId) => {
        const worker = await starter(tenantId);
        const span: { start: number; end?: number } = { start: Date.now() };
        spans.push(span);
        return {
          ...worker,
          stop: async () => {
            await worker.stop();
            span.end ??= Date.now();
          },
        };
      },
    });
    const out: string[] = [];
    const reportFile = join(await tempRoot(), 'report.json');
    const code = await main(
      ['run', '--scenarios', root, '--set', 'B', '--concurrency', '2', '--report', reportFile],
      { env: {}, out: (t) => out.push(t), err: (t) => out.push(t), target: async () => target },
    );
    if (code === 2) throw new Error(out.join(''));
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    if (report.sets[0]?.passed !== 2) {
      console.error(`worker log (${log.lines.length} lines):\n${log.lines.join('\n')}`);
    }
    expect(report.sets[0]).toMatchObject({ set: 'B', total: 2, passed: 2, failures: [] });
    expect(code).toBe(0);
    // Side by side: each worker started before the other stopped.
    const [a, b] = spans;
    expect(a && b && a.start < (b.end ?? 0) && b.start < (a.end ?? 0)).toBe(true);
    // The prepared folders are gone, and the bundle's own folders were never used.
    const listing = await sftp.exec(['sh', '-c', 'ls -A /home/spur/upload']);
    expect(listing.output.trim()).toBe('');
    expect(out.join('') + JSON.stringify(report)).not.toContain(SFTP_PASSWORD);
  });
});

// WP-314e AC1, AC2 and AC6: the demo route's channels moved onto the compose Mailpit and GreenMail
// (the images docker/compose.yaml pins, with the committed dev-only TLS material, per file on
// random ports): a file dropped as a mail attachment into an `imap` or `pop3` inbound channel,
// polled on its schedule, comes out translated as an attachment on an `smtp` outbound channel.

const MAIL_TLS = new URL('../../../docker/mail-tls/', import.meta.url);
const MAIL_CA = readFileSync(new URL('dev-only-ca.pem', MAIL_TLS), 'utf8');
const MAIL_USER = 'spur';
const MAIL_PASSWORD = 'int-test-mail-password';
const MAIL_TO = 'orders@partner.example';
const FIXTURES_MAIL = new URL('./fixtures/synthetic-mail/', import.meta.url);

/** The image docker/compose.yaml pins for one service. */
function composeImage(service: string): string {
  const compose = readFileSync(new URL('../../../docker/compose.yaml', import.meta.url), 'utf8');
  const image = new RegExp(`^ {2}${service}:\\n {4}image: (\\S+)$`, 'm').exec(compose)?.[1];
  if (image === undefined) throw new Error(`docker/compose.yaml has no ${service} image`);
  return image;
}

describe('WP-314e holdout runner on the smtp, imap and pop3 twins', () => {
  let mailpit: StartedTestContainer;
  let greenmail: StartedTestContainer;
  const tls = [{ source: fileURLToPath(MAIL_TLS), target: '/spur-mail-tls' }];

  beforeAll(async () => {
    [mailpit, greenmail] = await Promise.all([
      new GenericContainer(composeImage('mailpit'))
        .withEnvironment({
          MP_SMTP_AUTH_ACCEPT_ANY: 'true',
          MP_SMTP_TLS_CERT: '/spur-mail-tls/dev-only-server.pem',
          MP_SMTP_TLS_KEY: '/spur-mail-tls/dev-only-server-key.pem',
          MP_SMTP_REQUIRE_STARTTLS: 'true',
        })
        .withCopyDirectoriesToContainer(tls)
        .withExposedPorts(1025, 8025)
        .withWaitStrategy(Wait.forHttp('/readyz', 8025))
        .start(),
      new GenericContainer(composeImage('greenmail'))
        .withEnvironment({
          GREENMAIL_OPTS: [
            '-Dgreenmail.setup.test.imaps -Dgreenmail.setup.test.pop3s',
            '-Dgreenmail.hostname=0.0.0.0',
            '-Dgreenmail.tls.keystore.file=/spur-mail-tls/dev-only-server.p12',
            '-Dgreenmail.tls.keystore.password=dev-only-greenmail-keystore',
            `-Dgreenmail.users=${MAIL_USER}:${MAIL_PASSWORD}@spur.local`,
          ].join(' '),
        })
        .withCopyDirectoriesToContainer(tls)
        .withExposedPorts(3993, 3995)
        .withStartupTimeout(180_000)
        .start(),
    ]);
    // GreenMail listens before its TLS endpoints answer: wait until IMAPS takes a login.
    const probe = createMailboxDriver({ greenmailImaps: imapsEndpoint() });
    for (let attempt = 0; ; attempt++) {
      try {
        await probe.prepare(mailChannel('pop3'), { username: MAIL_USER, password: MAIL_PASSWORD });
        break;
      } catch (error) {
        if (attempt >= 60) throw error;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  });

  afterAll(async () => {
    await Promise.all([mailpit?.stop(), greenmail?.stop()]);
  });

  const imapsEndpoint = () => `${greenmail.getHost()}:${greenmail.getMappedPort(3993)}`;
  const mailChannel = (type: 'imap' | 'pop3') => ({
    id: 'probe',
    code: 'probe',
    direction: 'in' as const,
    type,
    settings: {
      host: greenmail.getHost(),
      port: greenmail.getMappedPort(type === 'imap' ? 3993 : 3995),
      caCertificate: MAIL_CA,
    },
  });

  it('REQ-SEC-004 AC1 AC2 AC6 synthetic imap and pop3 scenarios pass: each mail drop is polled on its schedule and the translated file is found as an smtp attachment', async () => {
    const root = await tempRoot();
    await cp(FIXTURES_MAIL, root, { recursive: true });
    for (const type of ['imap', 'pop3'] as const) {
      const upsert = `mutation HoldoutTwin($input: ChannelInput!) {
        upsertChannel(input: $input) { channel { id } errors { code field } }
      }`;
      const inbound = {
        host: greenmail.getHost(),
        port: greenmail.getMappedPort(type === 'imap' ? 3993 : 3995),
        security: 'tls',
        caCertificate: MAIL_CA,
        minAgeSeconds: 0,
        postAction: 'delete',
        ...(type === 'imap' ? { mailbox: 'INBOX' } : {}),
      };
      const outbound = {
        host: mailpit.getHost(),
        port: mailpit.getMappedPort(1025),
        security: 'starttls',
        caCertificate: MAIL_CA,
        from: 'edi@spur.example',
        to: [MAIL_TO],
        subject: 'Spur {artifactId}',
      };
      for (const input of [
        {
          id: DEMO_IDS.channels.in,
          code: 'demo-in',
          name: 'demo-in',
          direction: 'IN',
          type,
          settings: inbound,
          scheduleCron: '* * * * * *',
        },
        {
          id: DEMO_IDS.channels.out,
          code: 'demo-out',
          name: 'demo-out',
          direction: 'OUT',
          type: 'smtp',
          settings: outbound,
        },
      ]) {
        const data = await asAcme<{ upsertChannel: { errors: unknown[] } }>(upsert, { input });
        expect(data.upsertChannel.errors).toEqual([]);
      }
      const folder = join(root, 'sets', 'B', `orders-${type}`);
      await writeFile(join(folder, 'bundle.zip'), await exportDemoBundle());
      const manifestFile = join(folder, 'scenario.json');
      const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
      manifest.secrets['demo-in'] = { username: MAIL_USER, password: MAIL_PASSWORD };
      await writeFile(manifestFile, JSON.stringify(manifest));
    }

    const log = recordingLog();
    const target = createLocalTarget({
      apiUrl,
      db: app.db,
      startWorker: localWorkerStarter({ env, db: app.db, log, runtime }),
      twins: {
        ...defaultTwinDrivers,
        ...mailTwinDrivers({
          smtp: {
            apiUrl: `http://${mailpit.getHost()}:${mailpit.getMappedPort(8025)}`,
          },
          mailbox: { greenmailImaps: imapsEndpoint() },
        }),
      },
    });
    const out: string[] = [];
    const reportFile = join(await tempRoot(), 'report.json');
    const code = await main(['run', '--scenarios', root, '--set', 'B', '--report', reportFile], {
      env: {},
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      target: async () => target,
    });
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    if (report.sets[0]?.passed !== 2) {
      console.error(`worker log (${log.lines.length} lines):\n${log.lines.join('\n')}`);
    }
    expect(report.sets[0]).toMatchObject({ set: 'B', total: 2, passed: 2, failures: [] });
    expect(code).toBe(0);
    // AC6: no secret, address, subject or content in the output.
    const printed = out.join('') + JSON.stringify(report);
    for (const leak of [MAIL_PASSWORD, MAIL_TO, MAIL_USER, 'Spur holdout', 'PO-DEMO-1']) {
      expect(printed).not.toContain(leak);
    }
    // AC4: the scenarios left nothing in the twins.
    const smtp = createSmtpDriver({
      apiUrl: `http://${mailpit.getHost()}:${mailpit.getMappedPort(8025)}`,
    });
    const outChannel = {
      id: 'o',
      code: 'o',
      direction: 'out' as const,
      type: 'smtp',
      settings: { to: [MAIL_TO] },
    };
    expect(await smtp.list(outChannel, {})).toEqual([]);
  });

  it('REQ-SEC-004 AC3 AC4 the mail twins: a message left in the mailbox fails the setup and is removed by clean; a twin without TLS or a CA the twin does not chain to fails', async () => {
    const secrets = { username: MAIL_USER, password: MAIL_PASSWORD };
    const driver = createMailboxDriver({ greenmailImaps: imapsEndpoint() });
    await driver.prepare(mailChannel('imap'), secrets);
    await driver.drop(mailChannel('imap'), secrets, 'left.edi', Buffer.from('UNA'));
    await expect(driver.prepare(mailChannel('pop3'), secrets)).rejects.toThrow(
      'channel probe: the twin location is not empty',
    );
    await driver.clean(mailChannel('pop3'), secrets);
    await driver.prepare(mailChannel('imap'), secrets);
    // POP3S is not IMAP; the plain-text SMTP port of Mailpit offers no implicit TLS.
    const plain = {
      ...mailChannel('imap'),
      settings: {
        ...mailChannel('imap').settings,
        host: mailpit.getHost(),
        port: mailpit.getMappedPort(1025),
        timeoutMs: 5_000,
      },
    };
    await expect(driver.prepare(plain, secrets)).rejects.toThrow(
      'channel probe: the imap twin could not be reached over TLS',
    );
    const noCa = { ...mailChannel('imap'), settings: { ...mailChannel('imap').settings } };
    delete (noCa.settings as { caCertificate?: string }).caCertificate;
    await expect(driver.prepare(noCa, secrets)).rejects.toThrow(
      'channel probe: twin certificate does not match',
    );
  });
});

// WP-314g AC3 and AC6: a bundle of a passthrough route from a tenant of its own. RETAILCO's CONTRL
// goes out on leg 2 (its acknowledgement leg, WP-522b), not on the reply leg 1; BIGBOX, which
// acknowledges our files and has no deadline of its own, gets the passed-through ORDERS on leg 1.
// The scenario's fresh tenant has `defaultAckSlaMinutes: 90`.
const FIXTURES_ACKS = new URL('./fixtures/synthetic-acks/', import.meta.url);
const CONTRL_22 = JSON.parse(
  readFileSync(
    new URL('../../../packages/grammar-packs/edifact/CONTRL/CONTRL_22.json', import.meta.url),
    'utf8',
  ),
) as Record<string, unknown>;

/** Seeds the fixture tenant's rows and returns its id, admin key and folders root. */
async function seedAckFixture(): Promise<{ tenantId: string; key: string; root: string }> {
  const clock = new SystemClock();
  const { tenantId, key } = await createScenarioTenant(app.db, 'ack fixture', clock);
  const root = await mkdtemp(join(tmpdir(), 'spur-holdout-acks-'));
  const { orders } = (await demoRouteInput(root)).grammars;
  const rowId = () => randomUUID();
  const partners = { self: rowId(), retailco: rowId(), bigbox: rowId() };
  const channels = { in: rowId(), out: rowId(), contrl: rowId() };
  const routeId = rowId();
  const legs = { reply: rowId(), ack: rowId() };
  const checksum = (body: unknown) =>
    createHash('sha256').update(JSON.stringify(body)).digest('hex');
  await withTenant(app.db, tenantId, async (tx) => {
    for (const g of [orders, CONTRL_22 as unknown as typeof orders]) {
      await insertValidated(tx, grammar, {
        id: rowId(),
        tenantId,
        editype: String(g.editype),
        messageType: String(g.messageType),
        version: Number(g.version),
        status: 'published',
        extendsId: null,
        body: (g.body ?? g) as Record<string, unknown>,
        checksum: checksum(g.body ?? g),
      });
    }
    for (const [code, values] of Object.entries(DEMO_CODE_LISTS)) {
      const listId = rowId();
      await tx
        .insert(codeList)
        .values({ id: listId, tenantId, code, name: code, columns: [], updatedAt: clock.now() });
      await insertValidated(
        tx,
        codeListEntry,
        values.map((value) => ({ tenantId, listId, key: value, values: {} })),
      );
    }
    const partnerRows = [
      [partners.self, 'SELF', true, {}, '7000000000001'],
      [
        partners.retailco,
        'RETAILCO',
        false,
        {
          acknowledgement: {
            kind: 'edifact-contrl',
            level: 'interchange',
            when: 'always',
            outboundLegId: legs.ack,
          },
        },
        '7000000000002',
      ],
      [partners.bigbox, 'BIGBOX', false, { acknowledgesOurFiles: true }, '7000000000003'],
    ] as const;
    for (const [id, code, isSelf, attributes, gln] of partnerRows) {
      await insertValidated(tx, partner, {
        id,
        tenantId,
        code,
        name: code,
        isSelf,
        active: true,
        ackSlaMinutes: null,
        attributes,
      });
      await tx.insert(partnerIdentifier).values({
        id: rowId(),
        tenantId,
        partnerId: id,
        standard: 'edifact',
        qualifier: '14',
        value: gln,
      });
    }
    await insertValidated(tx, envelopeProfile, {
      id: rowId(),
      tenantId,
      partnerId: null,
      editype: 'edifact',
      settings: {
        editype: 'edifact',
        unaEmission: 'never',
        syntaxIdentifier: 'UNOC',
        syntaxVersion: '3',
        sender: { id: '7000000000001', qualifier: '14' },
        recipient: { id: '7000000000003', qualifier: '14' },
        testIndicator: false,
      },
    });
    // RETAILCO's own recipient id, so its CONTRL is an interchange to RETAILCO (REQ-ENV-005).
    await insertValidated(tx, envelopeProfile, {
      id: rowId(),
      tenantId,
      partnerId: partners.retailco,
      editype: 'edifact',
      settings: { editype: 'edifact', recipient: { id: '7000000000002', qualifier: '14' } },
    });
    const localdir = (id: string, code: string, direction: 'in' | 'out', folder: string) => ({
      id,
      tenantId,
      code,
      name: code,
      direction,
      type: 'localdir',
      settings: direction === 'in' ? { folder, postAction: 'delete' } : { folder },
      secretRef: null,
      scheduleCron: null,
      timezone: 'UTC',
      filenameTemplate: null,
      archive: false,
      active: true,
    });
    for (const c of [
      localdir(channels.in, 'ack-in', 'in', join(root, 'in')),
      localdir(channels.out, 'ack-out', 'out', join(root, 'out')),
      localdir(channels.contrl, 'ack-contrl', 'out', join(root, 'contrl')),
    ]) {
      await insertValidated(tx, channel, c);
    }
    await insertValidated(tx, route, {
      id: routeId,
      tenantId,
      code: 'ACK-PASS',
      name: 'Passthrough with an acknowledgement leg',
      mode: 'passthrough',
      active: true,
      settings: {},
    });
    await tx.insert(routeInbound).values({
      id: rowId(),
      tenantId,
      routeId,
      channelId: channels.in,
      editype: 'edifact',
      messageType: null,
      fixedFromPartnerId: null,
      fixedToPartnerId: null,
      unknownPartnerPolicy: 'error',
      seq: 1,
    });
    for (const [id, channelId, seq, messageType] of [
      [legs.reply, channels.out, 1, null],
      [legs.ack, channels.contrl, 2, 'CONTRL'],
    ] as const) {
      await insertValidated(tx, routeOutbound, {
        id,
        tenantId,
        routeId,
        channelId,
        editype: messageType === null ? null : 'edifact',
        messageType,
        toPartnerId: null,
        toGroupId: null,
        testIndicator: null,
        envelopeProfileId: null,
        mergePolicy: { kind: 'none' },
        seq,
      });
    }
  });
  return { tenantId, key, root };
}

describe('WP-314g acknowledgements in the scenario tenant', () => {
  it('WP-314g AC3 AC6 REQ-ACK-002 REQ-ACK-004 the CONTRL goes out on the partner leg, and the passed-through file is due after the tenant default', async () => {
    const fixture = await seedAckFixture();
    try {
      // The fixture tenant's configuration, exported as an admin would.
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${fixture.key}` },
        body: JSON.stringify({
          query:
            'mutation { exportConfig(scope: { all: true }) { bundle { id } errors { code field } } }',
        }),
      });
      const body = (await response.json()) as {
        data?: { exportConfig: { bundle: { id: string } | null; errors: unknown[] } };
        errors?: unknown;
      };
      if (body.data?.exportConfig.bundle == null) throw new Error(JSON.stringify(body));
      const id = body.data.exportConfig.bundle.id;
      const stream = await runtime.adapters.blobs.get(`t/${fixture.tenantId}/bundles/${id}.zip`);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      const bundle = Buffer.concat(chunks);
      // The leg travels by route code and seq, never by the fixture tenant's id (WP-522b).
      expect(bundle.includes(Buffer.from(fixture.tenantId))).toBe(false);

      const root = await tempRoot();
      await cp(FIXTURES_ACKS, root, { recursive: true });
      await writeFile(join(root, 'sets', 'A', 'acks-on-own-leg', 'bundle.zip'), bundle);

      const log = recordingLog();
      const local = createLocalTarget({
        apiUrl,
        db: app.db,
        startWorker: localWorkerStarter({ env, db: app.db, log, runtime }),
      });
      // Keeps the last artifact read of the scenario, to check `ackDueAt` after the run.
      let last: ArtifactView[] = [];
      let tenant = '';
      const target: Target = {
        kind: 'local',
        async open(setup) {
          const session = await local.open(setup);
          tenant = session.tenantId;
          return {
            ...session,
            tenantId: session.tenantId,
            outboundChannels: session.outboundChannels,
            drop: (c, n, b) => session.drop(c, n, b),
            outbound: (c) => session.outbound(c),
            artifacts: async () => {
              last = await session.artifacts();
              return last;
            },
            close: () => session.close(),
          };
        },
        close: () => local.close(),
      };
      const before = Date.now();
      const out: string[] = [];
      const reportFile = join(await tempRoot(), 'report.json');
      const code = await main(['run', '--scenarios', root, '--set', 'A', '--report', reportFile], {
        env: {},
        out: (t) => out.push(t),
        err: (t) => out.push(t),
        target: async () => target,
      });
      const after = Date.now();
      if (code === 2) throw new Error(out.join(''));
      const report = JSON.parse(await readFile(reportFile, 'utf8'));
      if (report.sets[0]?.passed !== 1) {
        console.error(`worker log (${log.lines.length} lines):\n${log.lines.join('\n')}`);
        console.error(JSON.stringify(report.sets[0]?.failures));
      }
      // AC6: one file on the acknowledgement leg's channel, sent; AC3: the expect.acks entry holds.
      expect(report.sets[0]).toMatchObject({ total: 1, passed: 1, failures: [] });
      expect(code).toBe(0);
      expect(tenant).not.toBe(fixture.tenantId);
      // AC6: the acknowledgement leg's file is the CONTRL, and none went out on the reply leg.
      const contrl = last.filter((a) => a.kind === 'file' && a.channel === 'ack-contrl');
      const reply = last.filter((a) => a.kind === 'file' && a.channel === 'ack-out');
      expect(contrl.map((a) => a.messageType)).toEqual(['CONTRL']);
      expect(reply.map((a) => a.messageType)).not.toContain('CONTRL');
      // AC3: BIGBOX's file is due 90 minutes (the tenant default) after it was sent.
      const due = Date.parse(reply[0]?.ackDueAt ?? '');
      const minutes = 90 * 60_000;
      expect(due).toBeGreaterThanOrEqual(before + minutes);
      expect(due).toBeLessThanOrEqual(after + minutes);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
});
