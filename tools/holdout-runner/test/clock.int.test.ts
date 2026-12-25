import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDbClient, type DbClient, seed } from '@spur/db';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type {} from '../../../packages/adapters-aws/test/global-setup.ts';
import type {} from '../../../packages/db/test/global-setup.ts';
import { migratedDatabase, type TestDatabase } from '../../../packages/db/test/helpers.ts';
import { main } from '../src/cli.ts';
import { spawnWorker, type WorkerLogLine } from '../src/local/child.ts';
import { inProcessApi } from '../src/local/env.ts';
import {
  type ApiInstance,
  holdoutQueueNames,
  type StackParts,
  scenarioEnv,
  sqsQueues,
  stackOpener,
} from '../src/local/stack.ts';
import { createLocalTarget } from '../src/local/target.ts';
import type { ArtifactView, Session, Target } from '../src/target.ts';
import { seedAckFixture } from './ack-fixture.ts';
import { tempRoot } from './helpers.ts';

// WP-314o on the compose services (Testcontainers, random host ports): each scenario's API and
// worker child run on its own clock and queues (WP-314k), so `clock` and `housekeeping` steps
// reach an acknowledgement deadline and a delivery backoff in seconds, in that scenario only.

const FIXTURES = new URL('./fixtures/synthetic-clock/', import.meta.url);
const ORDERS = await readFile(
  new URL('./fixtures/synthetic-clock/sets/B/ack-overdue/inbound/orders.edi', import.meta.url),
);
const CHANNELS = ['ack-in', 'ack-out', 'ack-contrl'];

let database: TestDatabase;
let owner: DbClient;
let app: DbClient;
let scratch: string;
let env: Record<string, string>;
let admin: ApiInstance;
let adminToken: string;
/** Fixture tenants whose bundles the tests apply, each with folders of its own. */
const fixtureRoots: string[] = [];

const url = (c: TestDatabase['app']) =>
  `postgres://${c.user}:${encodeURIComponent(String(c.password))}@${c.host}:${c.port}/${c.database}`;
const pgConfig = (c: TestDatabase['app']) => ({
  host: c.host,
  port: c.port,
  database: c.database,
  user: c.user,
  password: c.password,
});

/** The local stack environment on this run's containers. */
function stackEnv(): Record<string, string> {
  const id = randomUUID();
  const credentials = inject('s3Credentials');
  return {
    PATH: process.env.PATH ?? '',
    SPUR_RUNTIME: 'local',
    SPUR_DATABASE_URL: url(database.app),
    SPUR_AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    SPUR_AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
    SPUR_S3_ENDPOINT: inject('s3Endpoint'),
    SPUR_S3_BUCKET: `b-${id}`,
    SPUR_SQS_ENDPOINT: inject('sqsEndpoint'),
    SPUR_SQS_WAIT_SECONDS: '1',
    SPUR_QUEUE_VISIBILITY_SECONDS: '5',
    SPUR_DYNAMODB_ENDPOINT: inject('dynamoEndpoint'),
    SPUR_DYNAMODB_TABLE: `t-${id}`,
    SPUR_OPENSEARCH_URL: inject('opensearchUrl'),
    SPUR_SECRETS_FILE: join(scratch, 'secrets.env'),
    SPUR_AS2_STUB_DIR: join(scratch, 'as2'),
    SPUR_WATCH_STABLE_MS: '100',
    SPUR_WATCH_RESCAN_MS: '300',
  };
}

/**
 * A fresh acknowledgement fixture tenant (BIGBOX acknowledges within 60 minutes), exported as an
 * admin would through the admin API; returns the bundle and the fixture's folders root.
 */
async function ackBundle(bigboxSlaMinutes = 60): Promise<{ bundle: Uint8Array; root: string }> {
  const fixture = await seedAckFixture(app.db, { bigboxSlaMinutes });
  fixtureRoots.push(fixture.root);
  const response = await fetch(`${admin.base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${fixture.key}` },
    body: JSON.stringify({
      query: 'mutation { exportConfig(scope: { all: true }) { bundle { downloadUrl } } }',
    }),
  });
  const body = (await response.json()) as {
    data?: { exportConfig: { bundle: { downloadUrl?: string | null } | null } };
  };
  const download = body.data?.exportConfig.bundle?.downloadUrl;
  if (download == null) throw new Error(`no bundle: ${JSON.stringify(body)}`);
  const zip = await fetch(download);
  return { bundle: new Uint8Array(await zip.arrayBuffer()), root: fixture.root };
}

beforeAll(async () => {
  database = await migratedDatabase();
  owner = createDbClient(pgConfig(database.owner));
  app = createDbClient(pgConfig(database.app));
  await seed(owner.db);
  scratch = await mkdtemp(join(tmpdir(), 'spur-holdout-clock-'));
  await mkdir(join(scratch, 'as2'));
  env = stackEnv();
  // An API on queues of its own for the exports.
  adminToken = `admin-${randomUUID().slice(0, 8)}`;
  admin = await inProcessApi(scenarioEnv(env, adminToken));
});

afterAll(async () => {
  await admin?.close();
  await sqsQueues(env.SPUR_SQS_ENDPOINT)
    .delete(holdoutQueueNames(adminToken))
    .catch(() => {});
  await owner?.close();
  await app?.close();
  for (const root of [scratch, ...fixtureRoots]) {
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  }
});

/** Real stack parts that keep each worker's log lines, by tenant. */
function recordingParts() {
  const logs = new Map<string, WorkerLogLine[]>();
  const queues = sqsQueues(env.SPUR_SQS_ENDPOINT);
  const parts: StackParts = {
    startApi: inProcessApi,
    async startWorker(own, tenantId, control) {
      const lines: WorkerLogLine[] = logs.get(tenantId) ?? [];
      logs.set(tenantId, lines);
      return spawnWorker(own, tenantId, {
        onLog: (l) => lines.push(l),
        clockOffsetMs: control.clockOffsetMs,
        onHold: control.hold,
      });
    },
    deleteQueues: (names) => queues.delete(names),
  };
  return { parts, logs, queues };
}

async function until<T>(read: () => Promise<T | undefined>, what: string, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** The passed-through ORDERS on BIGBOX's leg, once it has been sent. */
const sentToBigbox = async (session: Session): Promise<ArtifactView | undefined> =>
  (await session.artifacts()).find(
    (a) => a.kind === 'file' && a.channel === 'ack-out' && a.stage === 'sent',
  );

/** Runs one scenario folder of the fixtures with `bundle`, through the CLI, on `target`. */
async function runFixture(name: string, bundle: Uint8Array, target: Target) {
  const root = await tempRoot();
  const folder = join(root, 'sets', 'B', name);
  await cp(new URL(`sets/B/${name}/`, FIXTURES), folder, { recursive: true });
  await writeFile(join(folder, 'bundle.zip'), bundle);
  const out: string[] = [];
  const reportFile = join(await tempRoot(), 'report.json');
  const begun = Date.now();
  const code = await main(['run', '--scenarios', root, '--set', 'B', '--report', reportFile], {
    env: {},
    out: (t) => out.push(t),
    err: (t) => out.push(t),
    target: async () => target,
  });
  if (code === 2) throw new Error(out.join(''));
  const report = JSON.parse(await readFile(reportFile, 'utf8'));
  return { code, set: report.sets[0], seconds: (Date.now() - begun) / 1000 };
}

describe('WP-314o clock and housekeeping steps on the local target', () => {
  it('WP-314o AC1 REQ-ACK-004 a file to a partner with a 60-minute deadline is overdue after clock 3,700 s and housekeeping', async () => {
    const { bundle } = await ackBundle();
    const rec = recordingParts();
    const target = createLocalTarget({ db: app.db, openStack: stackOpener(env, rec.parts) });
    const result = await runFixture('ack-overdue', bundle, target);
    if (result.set?.passed !== 1) {
      for (const [tenant, lines] of rec.logs) {
        console.error(tenant, lines.map((l) => `${l.level} ${l.event}`).join('\n'));
      }
    }
    expect(result.set).toMatchObject({ total: 1, passed: 1, failures: [] });
    expect(result.code).toBe(0);
    // The scenario's worker ran the pass, and its sweep saw one item.
    const [lines = []] = [...rec.logs.values()];
    expect(lines.some((l) => l.event === 'acks.sweep_done' && l.level === 'info')).toBe(true);
    await target.close();
  });

  it('CR-037 section 13 expect.artifacts WP-541 AC2 artifacts, acks and errors from before two 30-day clock steps are still seen', async () => {
    // BIGBOX's deadline is past both steps, so the file stays expected (no housekeeping step).
    const { bundle } = await ackBundle(200_000);
    const rec = recordingParts();
    const target = createLocalTarget({ db: app.db, openStack: stackOpener(env, rec.parts) });
    let seen: ArtifactView[] = [];
    const reading: Target = {
      kind: 'local',
      async open(setup) {
        const session = await target.open(setup);
        return {
          ...session,
          async artifacts(read) {
            seen = await session.artifacts(read);
            return seen;
          },
        };
      },
      close: () => target.close(),
    };
    const result = await runFixture('artifacts-after-clock', bundle, reading);
    if (result.set?.passed !== 1) {
      console.error(JSON.stringify(result.set?.failures));
      for (const [tenant, lines] of rec.logs) {
        console.error(tenant, lines.map((l) => `${l.level} ${l.event}`).join('\n'));
      }
    }
    expect(result.set).toMatchObject({ total: 1, passed: 1, failures: [] });
    expect(result.code).toBe(0);
    // The last read, after both steps, still held both inbound files.
    expect(seen.filter((a) => a.kind === 'file' && a.direction === 'in')).toHaveLength(2);
    await reading.close();
  });

  it('WP-314o AC2 REQ-ENG-006 a delivery that failed once is retried after a clock step past its backoff, not after a minute, and sent once', async () => {
    const { bundle, root } = await ackBundle();
    const out = join(root, 'out');
    const rec = recordingParts();
    const local = createLocalTarget({ db: app.db, openStack: stackOpener(env, rec.parts) });
    let requeuedAt = 0;
    /** What the runner last read from BIGBOX's channel: its final check. */
    let delivered: string[] = [];
    // The bundle's BIGBOX folder is missing until the clock step, so the first delivery fails
    // (CHANNEL_UNREACHABLE) and waits for its one-minute backoff step (section 8).
    const target: Target = {
      kind: 'local',
      async open(setup) {
        const session = await local.open(setup);
        await rm(out, { recursive: true, force: true });
        const lines = () => rec.logs.get(session.tenantId) ?? [];
        return {
          ...session,
          tenantId: session.tenantId,
          outboundChannels: session.outboundChannels,
          drop: (c, n, b) => session.drop(c, n, b),
          async outbound(c) {
            const files = await session.outbound(c);
            if (c === 'ack-out') delivered = files.map((f) => f.name);
            return files;
          },
          artifacts: (read) => session.artifacts(read),
          async advanceClock(seconds) {
            const requeued = await until(
              async () => lines().find((l) => l.event === 'stage.requeued'),
              'the failed delivery to be requeued',
            );
            requeuedAt = Date.now();
            expect(requeued).toMatchObject({ delaySeconds: 60, attempt: 1 });
            await mkdir(out);
            await session.advanceClock?.(seconds);
          },
          close: () => session.close(),
        };
      },
      close: () => local.close(),
    };
    const result = await runFixture('retry-after-clock', bundle, target);
    expect(result.set).toMatchObject({ total: 1, passed: 1, failures: [] });
    expect(result.code).toBe(0);
    // Retried and sent well inside the minute the queue delay would have taken.
    expect(requeuedAt).toBeGreaterThan(0);
    expect(result.seconds).toBeLessThan(50);
    const [lines = []] = [...rec.logs.values()];
    const retries = lines.filter((l) => l.event === 'deliver.retry');
    expect(retries).toHaveLength(1);
    // One file under its one name; the scenario's expect.events pins one SENT event, and its
    // extraOutbound allows no other name on the channel.
    expect(delivered).toEqual(['orders.edi']);
    await target.close();
  });

  it('WP-314n AC1 REQ-ENG-003 a worker killed while it delivers a file is restarted past the lease and a housekeeping pass, and the file is delivered exactly once', async () => {
    const { bundle, root } = await ackBundle();
    const out = join(root, 'out');
    // A FIFO at the upload's temporary name (`.<name>.spur-tmp`, REQ-ENG-006) holds the delivery
    // in `processing`, under its lease, until the worker is killed. The twin ignores temporary
    // names, so the folder still counts as empty.
    const fifo = join(out, '.orders.edi.spur-tmp');
    const rec = recordingParts();
    const local = createLocalTarget({ db: app.db, openStack: stackOpener(env, rec.parts) });
    const faults: string[] = [];
    /** What the runner last read from BIGBOX's channel: its final check. */
    let delivered: string[] = [];
    const target: Target = {
      kind: 'local',
      async open(setup) {
        const session = await local.open(setup);
        execFileSync('mkfifo', [fifo]);
        return {
          ...session,
          tenantId: session.tenantId,
          outboundChannels: session.outboundChannels,
          drop: (c, n, b) => session.drop(c, n, b),
          async outbound(c) {
            const files = await session.outbound(c);
            if (c === 'ack-out') delivered = files.map((f) => f.name);
            return files;
          },
          artifacts: (read) => session.artifacts(read),
          async fault(step) {
            faults.push(`${step.fault} ${step.state}`);
            // Gone before the new worker starts, so its delivery can write.
            if (step.fault === 'worker' && step.state === 'running')
              await rm(fifo, { force: true });
            await session.fault?.(step);
          },
          close: () => session.close(),
        };
      },
      close: () => local.close(),
    };
    const result = await runFixture('killed-worker', bundle, target);
    if (result.set?.passed !== 1) {
      console.error(JSON.stringify(result.set?.failures));
      for (const [tenant, lines] of rec.logs) {
        console.error(tenant, lines.map((l) => `${l.level} ${l.event}`).join('\n'));
      }
    }
    expect(result.set).toMatchObject({ total: 1, passed: 1, failures: [] });
    expect(result.code).toBe(0);
    expect(faults).toEqual(['worker stopped', 'worker running']);
    // Exactly once: the scenario's expect.events holds one SENT event on the file across both
    // workers (a second send would overwrite the same name, so the listing alone cannot tell),
    // and the channel holds that one name.
    expect(delivered).toEqual(['orders.edi']);
    // The restarted worker took the killed delivery over once its lease had run out on the moved
    // clock: from the job's redelivery or from the stuck-lease sweep, whichever came first.
    const [lines = []] = [...rec.logs.values()];
    expect(lines.filter((l) => l.event === 'housekeeping.done')).toHaveLength(1);
    await target.close();
  });

  it("WP-314o AC3 two scenarios at once: the one that moves its clock makes its own file overdue, never the other's", async () => {
    const [one, two] = [await ackBundle(), await ackBundle()];
    const rec = recordingParts();
    const target = createLocalTarget({ db: app.db, openStack: stackOpener(env, rec.parts) });
    const setup = (name: string, bundle: Uint8Array) => ({
      name,
      bundle,
      secrets: {},
      channels: CHANNELS,
    });
    const [a, b] = await Promise.all([
      target.open(setup('clock a', one.bundle)),
      target.open(setup('clock b', two.bundle)),
    ]);
    try {
      const sentAt = Date.now();
      await Promise.all([
        a.drop('ack-in', 'orders.edi', ORDERS),
        b.drop('ack-in', 'orders.edi', ORDERS),
      ]);
      await until(() => sentToBigbox(a), 'scenario a to send');
      await until(() => sentToBigbox(b), 'scenario b to send');

      await a.advanceClock?.(3_700);
      await a.housekeeping?.();
      await b.housekeeping?.();

      const fileA = await sentToBigbox(a);
      const fileB = await sentToBigbox(b);
      expect(fileA?.ackState).toBe('overdue');
      expect(fileB?.ackState).toBe('expected');
      // B's deadline is on the system clock: 60 minutes after it was sent, now.
      const dueB = Date.parse(fileB?.ackDueAt ?? '');
      expect(dueB).toBeGreaterThanOrEqual(sentAt + 3_600_000);
      expect(dueB).toBeLessThanOrEqual(Date.now() + 3_600_000);
      // Each sweep saw its own tenant only: B's found nothing to mark.
      const sweeps = (tenant: string) =>
        (rec.logs.get(tenant) ?? []).filter((l) => l.event === 'acks.sweep_done');
      expect(sweeps(a.tenantId).map((l) => l.overdue)).toContain(1);
      expect(sweeps(b.tenantId).map((l) => l.overdue)).not.toContain(1);
    } finally {
      await a.close();
      await b.close();
      await target.close();
    }
    // Other test files make queues on the same ElasticMQ at the same time: this test's only.
    const own = (await rec.queues.list()).filter((q) => /^spur-holdout-clock-[ab]-/.test(q));
    expect(own).toEqual([]);
  });
});
