// The chaos suite's side of its worker processes (WP-608b): the compose stack environment, the
// mixed file set, the worker process started and killed by its own pid, and what a run left
// behind, read from the stores. Ids, counts and hashes only: never payload in a message.
import { type ChildProcess, fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createLocalSqsClient,
  localQueueUrls,
  parseLocalStackEnv,
  QUEUE_NAMES,
  SqsJobConsumer,
} from '@spur/adapters-aws';
import { DEMO_SAMPLE_ORDERS } from '@spur/db';
import type { MergePolicy } from '@spur/domain';
import type { Artifact, JobHandler, QueueName, RunCounts, TrackingStore } from '@spur/ports';
import { inject, onTestFinished } from 'vitest';
import type {} from '../../../../packages/adapters-aws/test/global-setup.ts';
import {
  buildLocalRuntime,
  demoConfig,
  demoRouteInput,
  type LocalRuntime,
} from '../../src/local/index.ts';
import { lineage, silentLog, TENANT, waitFor } from '../local/support.ts';
import { CHAOS_CHILD_VARIABLE, type ChildPlan } from './plan.ts';

export { TENANT };

/** A small seeded generator (mulberry32): the same seed gives the same run. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The demo interchange with `docs` ORDERS messages, each with its own order number. */
export function interchange(file: number, docs: number): string {
  const start = DEMO_SAMPLE_ORDERS.indexOf('UNH+');
  const end = DEMO_SAMPLE_ORDERS.indexOf('UNZ+');
  const message = DEMO_SAMPLE_ORDERS.slice(start, end);
  const ref = `C${String(file).padStart(7, '0')}`;
  const body = Array.from({ length: docs }, (_, i) =>
    message
      .replace('UNH+1+', `UNH+${i + 1}+`)
      .replace("UNT+11+1'", `UNT+11+${i + 1}'`)
      .replace('PO-DEMO-1', `PO-${file}-${i + 1}`),
  ).join('');
  return `${DEMO_SAMPLE_ORDERS.slice(0, start).replace('DEMO0001', ref)}${body}UNZ+${docs}+${ref}'\n`;
}

export interface ChaosFile {
  name: string;
  docs: number;
  body: string;
}

/**
 * `count` files of mixed sizes from `seed`: mostly single documents, some of 2, 3 and 5 (the
 * section 17 chaos runs use a few hundred; the default here stays small on a shared machine,
 * SPEC-Q-861).
 */
export function mixedFiles(seed: number, count: number): ChaosFile[] {
  const next = seeded(seed);
  const sizes = [1, 1, 1, 2, 3, 5];
  return Array.from({ length: count }, (_, i) => {
    const docs = sizes[Math.floor(next() * sizes.length)] ?? 1;
    return { name: `chaos-${i}.edi`, docs, body: interchange(i, docs) };
  });
}

/**
 * Files per chaos run, `fallback` unless `SPUR_CHAOS_FILES` raises it for a longer run by hand
 * (SPEC-Q-861).
 */
export const chaosFiles = (fallback: number): number =>
  Number(process.env.SPUR_CHAOS_FILES ?? fallback);
export const FILES = chaosFiles(8);

/** The control numbers a file carries: its interchange's, groups' and messages' (Q-281). */
export function controlNumbers(body: string): number {
  return body.split("'").filter((segment) => /^\s*(UNB|UNG|UNH)\+/.test(segment)).length;
}

/**
 * REQ-TRK-002 (CR-031) for a file: 28 units for one document, 15 per document at 500, on the
 * straight line between for the sizes in between (Q-860), plus 2 for each control number the file
 * carries (Q-281).
 */
export function writeBudget(file: Pick<ChaosFile, 'docs' | 'body'>): number {
  const line = 28 + ((file.docs - 1) * (15 * 500 - 28)) / 499;
  return Math.floor(line) + 2 * controlNumbers(file.body);
}

export interface ChaosStack {
  env: Record<string, string>;
  root: string;
  inbound: string;
  outbound: string;
  /** The test's own reads and the snapshot publish; closed after the test. */
  runtime: LocalRuntime;
}

export interface StackOptions {
  merge?: MergePolicy;
  /**
   * Receive through the scheduled poll (`pollChannel`, the path of AWS ingest) instead of the
   * folder watch: the inbound channel polls every two seconds and the watch never settles a file.
   */
  poll?: boolean;
  /**
   * Seconds before an unacknowledged job is delivered again. Default 5, so a killed process's jobs
   * come back quickly; a run that counts repeated deliveries sets more, so no job slow enough to
   * outlast it is delivered again uncounted.
   */
  visibilitySeconds?: number;
}

/** Every two seconds, on the worker's clock (node-cron's seconds field). */
const POLL_CRON = '*/2 * * * * *';

/** Its own table, bucket and queues on the compose services, and the demo route published. */
export async function chaosStack(options: StackOptions = {}): Promise<ChaosStack> {
  const merge = options.merge ?? { kind: 'none' };
  const poll = options.poll === true;
  const id = randomUUID();
  const sqs = inject('sqsEndpoint');
  const credentials = inject('s3Credentials');
  const queue = (name: string) => `${sqs}/000000000000/q-${id}-${name}`;
  const root = await mkdtemp(join(tmpdir(), 'spur-chaos-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const inbound = join(root, 'inbound');
  const outbound = join(root, 'outbound');
  await mkdir(inbound, { recursive: true });
  await mkdir(outbound, { recursive: true });
  const env: Record<string, string> = {
    SPUR_RUNTIME: 'local',
    SPUR_AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    SPUR_AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
    SPUR_S3_ENDPOINT: inject('s3Endpoint'),
    SPUR_S3_BUCKET: `b-${id}`,
    SPUR_SQS_ENDPOINT: sqs,
    SPUR_SQS_INGEST_URL: queue('ingest'),
    SPUR_SQS_PROCESS_URL: queue('process'),
    SPUR_SQS_FLUSH_URL: queue('flush'),
    SPUR_SQS_DELIVER_URL: queue('deliver'),
    SPUR_SQS_LARGE_URL: queue('large'),
    SPUR_SQS_WAIT_SECONDS: '1',
    SPUR_QUEUE_VISIBILITY_SECONDS: String(options.visibilitySeconds ?? 5),
    SPUR_DYNAMODB_ENDPOINT: inject('dynamoEndpoint'),
    SPUR_DYNAMODB_TABLE: `t-${id}`,
    SPUR_OPENSEARCH_URL: inject('opensearchUrl'),
    SPUR_SECRETS_FILE: join(root, 'secrets.env'),
    SPUR_WORKER_TENANTS: TENANT,
    // The poll path: the watch's timers outlast the test, so only the poll receives.
    SPUR_WATCH_STABLE_MS: poll ? '3600000' : '100',
    SPUR_WATCH_RESCAN_MS: poll ? '3600000' : '500',
    SPUR_AS2_STUB_DIR: join(root, 'as2'),
    // The queued safety net within one restart's clock move (CR-035 Decision 1).
    SPUR_STALE_QUEUED_SECONDS: '300',
    // Both caps set, so no file of the run takes the large-file path (CR-044).
    SPUR_MAX_FILE_BYTES: String(50 * 1024 * 1024),
    SPUR_LARGE_FILE_MAX_BYTES: String(50 * 1024 * 1024),
  };
  const runtime = await buildLocalRuntime('local', env, { logger: silentLog });
  onTestFinished(() => runtime.close());
  const input = {
    ...(await demoRouteInput(root)),
    inboundFolder: inbound,
    outboundFolder: outbound,
  };
  const config = demoConfig(input, runtime.adapters.clock);
  const routes = config.routes.map((r) => ({
    ...r,
    outbound: r.outbound.map((leg) => ({ ...leg, mergePolicy: merge })),
  }));
  const channels = config.channels.map((c) =>
    poll && c.direction === 'in'
      ? { ...c, scheduleCron: POLL_CRON, settings: { ...c.settings, minAgeSeconds: 0 } }
      : c,
  );
  await runtime.adapters.configSnapshots.publish(TENANT, { ...config, routes, channels });
  return { env, root, inbound, outbound, runtime };
}

/** Drops each file into the watched folder, written aside and renamed in as an upload lands. */
export async function dropFiles(
  stack: Pick<ChaosStack, 'root' | 'inbound'>,
  files: readonly ChaosFile[],
): Promise<void> {
  for (const f of files) {
    const temp = join(stack.root, `${f.name}.part`);
    await writeFile(temp, f.body);
    await rename(temp, join(stack.inbound, f.name));
  }
}

/** One worker process of the suite. */
export interface ChaosWorker {
  readonly pid: number | undefined;
  /** Resolves when the process has stopped at its kill point. */
  readonly trapped: Promise<void>;
  housekeeping(): Promise<void>;
  /** SIGKILL to this process only, by its own handle; resolves once it has exited. */
  kill(): Promise<void>;
  stop(): Promise<void>;
}

const CHILD = new URL('./worker-child.ts', import.meta.url);

export async function startWorker(
  stack: ChaosStack,
  options: Omit<ChildPlan, 'env' | 'inbound' | 'reportFile'>,
): Promise<ChaosWorker> {
  const plan: ChildPlan = {
    ...options,
    env: stack.env,
    inbound: stack.inbound,
    reportFile: reportFile(stack),
  };
  const child: ChildProcess = fork(CHILD, [], {
    env: { ...process.env, [CHAOS_CHILD_VARIABLE]: JSON.stringify(plan) },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  let trappedNow: () => void = () => {};
  const trapped = new Promise<void>((resolve) => {
    trappedNow = resolve;
  });
  const waiting = new Map<number, () => void>();
  let nextId = 0;
  const ready = new Promise<void>((resolve, reject) => {
    child.on('message', (m: { op?: string; id?: number }) => {
      if (m.op === 'ready') resolve();
      if (m.op === 'trapped') trappedNow();
      if (m.op === 'done') waiting.get(m.id ?? -1)?.();
    });
    void exited.then(() => reject(new Error('the chaos worker exited before it was ready')));
  });
  await ready;
  return {
    pid: child.pid,
    trapped,
    housekeeping: () =>
      new Promise<void>((resolve) => {
        if (!child.connected) {
          resolve();
          return;
        }
        const id = nextId++;
        waiting.set(id, resolve);
        child.send({ op: 'housekeeping', id });
        void exited.then(resolve);
      }),
    async kill() {
      child.kill('SIGKILL');
      await exited;
    },
    async stop() {
      if (child.connected) child.send({ op: 'stop' });
      await exited;
    },
  };
}

const reportFile = (stack: ChaosStack) => join(stack.root, 'report.jsonl');

export interface ChaosReport {
  /** Tracking write units of every worker process, killed ones included. */
  units: number;
  /** Job messages sent, and sent again by the duplicating queue (NFR-09). */
  jobs: number;
  repeats: number;
  roots: { id: string; filename: string }[];
  /**
   * Roots a process was about to create and named no further: created, if at all, by a process
   * killed between the store's write and its answer (Q-862). Read with `createdIntents`.
   */
  intents: { id: string; filename: string }[];
  /** The clock offset the last process reached. */
  clockOffsetMs: number;
  /** Deletes of an inbound file, and how many of them came before its bytes were stored. */
  sourcesRemoved: number;
  removedBeforeStored: number;
}

export async function readReport(stack: ChaosStack): Promise<ChaosReport> {
  const text = await readFile(reportFile(stack), 'utf8').catch(() => '');
  const report: ChaosReport = {
    units: 0,
    jobs: 0,
    repeats: 0,
    roots: [],
    intents: [],
    clockOffsetMs: 0,
    sourcesRemoved: 0,
    removedBeforeStored: 0,
  };
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const r = JSON.parse(line) as Record<string, unknown>;
    if (r.op === 'units') report.units += r.units as number;
    if (r.op === 'sent') {
      report.jobs += r.count as number;
      report.repeats += r.repeats as number;
    }
    // A poll job delivered again goes on in its run, so its file's root id comes back: kept once.
    if (r.op === 'root' && !report.roots.some((x) => x.id === r.id)) {
      report.roots.push({ id: String(r.id), filename: String(r.filename) });
    }
    if (r.op === 'root-intent' && !report.intents.some((x) => x.id === r.id)) {
      report.intents.push({ id: String(r.id), filename: String(r.filename) });
    }
    if (r.op === 'clock') report.clockOffsetMs = Math.max(report.clockOffsetMs, Number(r.offsetMs));
    if (r.op === 'source-removed') {
      report.sourcesRemoved += 1;
      if (r.stored !== true) report.removedBeforeStored += 1;
    }
  }
  report.intents = report.intents.filter((i) => !report.roots.some((x) => x.id === i.id));
  return report;
}

/** The intents of `report` whose root exists: roots of a process killed inside its create. */
export async function createdIntents(
  tracking: TrackingStore,
  report: ChaosReport,
): Promise<{ id: string; filename: string }[]> {
  const found = await Promise.all(
    report.intents.map(async (i) => ((await tracking.getArtifact(TENANT, i.id)) ? i : undefined)),
  );
  return found.filter((i) => i !== undefined);
}

/**
 * The outbound files by content, each with how many files hold it: the hash of the file's JSON
 * documents in a fixed order, because a `per-run` merged file orders its documents by their ids,
 * which come from the run (REQ-ENG-004).
 */
export async function outboundHashes(stack: ChaosStack): Promise<Map<string, number>> {
  const hashes = new Map<string, number>();
  for (const name of await readdir(stack.outbound)) {
    if (name.startsWith('.')) continue;
    const parsed: unknown = JSON.parse(await readFile(join(stack.outbound, name), 'utf8'));
    const docs = (Array.isArray(parsed) ? parsed : [parsed]).map((d) => JSON.stringify(d)).sort();
    const hash = createHash('sha256').update(docs.join('\n')).digest('hex');
    hashes.set(hash, (hashes.get(hash) ?? 0) + 1);
  }
  return hashes;
}

const shape = (a: Artifact) => `${a.kind}/${a.direction}/${a.stage}/${a.status}`;

export interface RootOutcome {
  root: Artifact;
  below: Artifact[];
  run: { status: string; counts: RunCounts };
}

/** The stage and status of each root's lineage and run, as one line: no payload. */
export async function unsettled(stack: ChaosStack): Promise<string> {
  const { tracking } = stack.runtime.adapters;
  const lines: string[] = [];
  for (const { id, filename } of (await readReport(stack)).roots) {
    const root = await tracking.getArtifact(TENANT, id);
    const run = root === null ? null : await tracking.getRun(TENANT, root.runId);
    const below = (await lineage(tracking, id)).map(shape);
    lines.push(
      `${filename} ${root === null ? 'missing' : shape(root)} run ${run?.status} [${below}]`,
    );
  }
  return lines.join('; ');
}

/** Each root's artifacts and run, once nothing of it is queued or processing. */
export async function settledRoots(
  tracking: TrackingStore,
  roots: readonly { id: string }[],
): Promise<RootOutcome[] | undefined> {
  const out: RootOutcome[] = [];
  for (const { id } of roots) {
    const root = await tracking.getArtifact(TENANT, id);
    if (root === null) return undefined;
    // A `per-run` merged file is a child of each of its documents: kept once.
    const below = [...new Map((await lineage(tracking, id)).map((a) => [a.id, a])).values()];
    if ([root, ...below].some((a) => a.status === 'queued' || a.status === 'processing')) {
      return undefined;
    }
    const run = await tracking.getRun(TENANT, root.runId);
    if (run === null || run.status === 'running') return undefined;
    out.push({
      root,
      below,
      run: { status: run.status, counts: await tracking.getRunCounts(TENANT, run.id) },
    });
  }
  return out;
}

/**
 * What a file of `docs` documents must leave on the demo route: its lineage's shapes. Merge `none`
 * sends a file per document; `per-run` one merged file (`enveloped`) and its delivery (`sent`).
 */
export function expectedShapes(docs: number, merge: MergePolicy['kind'] = 'none'): string[] {
  const each = ['document/in/parsed/ok', 'document/out/translated/ok'];
  if (merge === 'none') each.push('file/out/sent/ok');
  const merged = merge === 'none' ? [] : ['file/out/enveloped/ok', 'file/out/sent/ok'];
  return [
    'file/in/received/ok',
    ...Array.from({ length: docs }, () => each).flat(),
    ...merged,
  ].sort();
}

export const shapesOf = (o: RootOutcome): string[] => [o.root, ...o.below].map(shape).sort();

/**
 * The run's counts as its artifacts' statuses add up: exact counts (CR-031). A merged file and its
 * delivery stay out of their run's counts (CR-031 `counted: false`).
 */
export function countedStatuses(o: RootOutcome, merge: MergePolicy['kind'] = 'none') {
  const counts: Record<string, number> = { pending: 0, ok: 0, error: 0 };
  const counted = (a: Artifact) =>
    a.runId === o.root.runId && (merge === 'none' || a.kind !== 'file' || a.direction !== 'out');
  for (const a of [o.root, ...o.below].filter(counted)) {
    if (a.status === 'ok') counts.ok = (counts.ok ?? 0) + 1;
    else if (a.status === 'error') counts.error = (counts.error ?? 0) + 1;
  }
  return counts;
}

/** Waits for `probe`, asking the worker for a housekeeping pass now and then. */
export async function settle<T>(
  worker: ChaosWorker,
  probe: () => Promise<T | undefined>,
  timeoutMs = 240_000,
): Promise<T> {
  let last = 0;
  return waitFor(async () => {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() - last > 3_000) {
      last = Date.now();
      await worker.housekeeping();
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    return undefined;
  }, timeoutMs);
}

/** Job messages left in the stack's dead-letter queues; reading them removes them. */
export async function deadLettered(stack: ChaosStack): Promise<number> {
  const env = parseLocalStackEnv(stack.env);
  const urls = localQueueUrls(env);
  const dlq = Object.fromEntries(
    Object.entries(urls).map(([q, url]) => [q, `${url}-dlq`]),
  ) as typeof urls;
  const client = createLocalSqsClient(env);
  let count = 0;
  const consumer = new SqsJobConsumer({ client, queueUrls: dlq, waitTimeSeconds: 1 });
  const handler: JobHandler = async (batch) => {
    count += batch.length;
    return [];
  };
  const handlers = Object.fromEntries(QUEUE_NAMES.map((q) => [q, handler])) as Record<
    QueueName,
    JobHandler
  >;
  const stop = await consumer.start(handlers);
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  await stop();
  client.destroy();
  return count;
}

/** Runs `files` through one worker process to their end state: a clean run, or every job sent 2-3 times. */
export async function runFiles(
  files: readonly ChaosFile[],
  options: StackOptions & { duplicate?: boolean } = {},
) {
  const stack = await chaosStack(options);
  const worker = await startWorker(stack, {
    clockOffsetMs: 0,
    duplicate: options.duplicate ?? false,
  });
  await dropFiles(stack, files);
  const outcomes = await settle(worker, async () => {
    const { roots } = await readReport(stack);
    if (roots.length < files.length) return undefined;
    return settledRoots(stack.runtime.adapters.tracking, roots);
  });
  await worker.stop();
  return {
    outcomes,
    outputs: await outboundHashes(stack),
    report: await readReport(stack),
    deadLettered: await deadLettered(stack),
  };
}
