// The chaos suite's side of its worker processes (WP-608b): the compose stack environment, the
// mixed file set, the worker process started and killed by its own pid, and what a run left
// behind, read from the stores. Ids, counts and hashes only: never payload in a message.
import { type ChildProcess, fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bootstrapQueues,
  createLocalSqsClient,
  localQueueUrls,
  parseLocalStackEnv,
  QUEUE_NAMES,
  SqsJobConsumer,
} from '@spur/adapters-aws';
import { DEMO_SAMPLE_ORDERS } from '@spur/db';
import type { DocumentJob, MergePolicy } from '@spur/domain';
import { ATTEMPT_LIMIT } from '@spur/engine';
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
  /**
   * The queues' `maxReceiveCount`, default 5 (section 4). Only a test that kills workers on purpose
   * raises it, to `receivesUnderKills` (SPEC-Q-874).
   */
  maxReceiveCount?: number;
}

/**
 * SPEC-Q-874: the most receives one job message can take in a test that starts `processes` worker
 * processes one after another, kills some and stops the rest, with no fault in the engine.
 * - Each process leaves at most one receive of a message unanswered. A process takes one batch at
 *   a time per queue and deletes it only once its handler has returned for all of it, so a kill or
 *   a stop finds a message either in the batch in hand or in one receive on the wire, not both.
 * - The engine answers every other receive: it fails a retryable stage for a redelivery at most
 *   `ATTEMPT_LIMIT - 1` times and acks on the `ATTEMPT_LIMIT`th receive (receive counts that kills
 *   raised only make it give up sooner), and a job that finds its work taken acks at once.
 * So `processes + ATTEMPT_LIMIT` receives. With that `maxReceiveCount` a kill can never move a
 * message to a dead-letter queue, while a job the engine keeps answering as failed (a lease or
 * run-check error, which have no attempt limit) or never answers still gets there.
 */
export const receivesUnderKills = (processes: number): number => processes + ATTEMPT_LIMIT;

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
    SPUR_SQS_WEBHOOK_URL: queue('webhook'),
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
  if (options.maxReceiveCount !== undefined) {
    // Before the runtime, whose own bootstrap leaves existing queues alone.
    const sqsEnv = parseLocalStackEnv(env);
    const client = createLocalSqsClient(sqsEnv);
    try {
      await bootstrapQueues(client, localQueueUrls(sqsEnv), {
        visibilityTimeoutSeconds: Number(env.SPUR_QUEUE_VISIBILITY_SECONDS),
        maxReceiveCount: options.maxReceiveCount,
      });
    } finally {
      client.destroy();
    }
  }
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

/** A job message found in one of the stack's dead-letter queues. */
export interface DeadLetter {
  queue: QueueName;
  messageId: string;
  stage: string;
  artifactId: string;
  /**
   * `ApproximateReceiveCount` as the dead-letter queue reports it. ElasticMQ keeps the message id
   * and the count of the source queue's receives, and adds this read: 6 for a message moved after
   * five receives.
   */
  receiveCount: number;
}

/**
 * The job messages in the stack's dead-letter queues. They are read and left in place (the reader
 * answers each as failed), so a second read after their visibility timeout sees them again.
 */
export async function deadLettered(stack: Pick<ChaosStack, 'env'>): Promise<DeadLetter[]> {
  const env = parseLocalStackEnv(stack.env);
  const urls = localQueueUrls(env);
  const dlq = Object.fromEntries(
    Object.entries(urls).map(([q, url]) => [q, `${url}-dlq`]),
  ) as typeof urls;
  const client = createLocalSqsClient(env);
  const found = new Map<string, DeadLetter>();
  const consumer = new SqsJobConsumer({ client, queueUrls: dlq, waitTimeSeconds: 1 });
  const handlers = Object.fromEntries(
    QUEUE_NAMES.map((queue) => [
      queue,
      (async (batch) => {
        for (const { messageId, receiveCount, job } of batch) {
          const { stage, artifactId } = job as DocumentJob;
          found.set(messageId, { queue, messageId, stage, artifactId, receiveCount });
        }
        return batch.map((j) => j.messageId);
      }) satisfies JobHandler,
    ]),
  ) as Record<QueueName, JobHandler>;
  const stop = await consumer.start(handlers);
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  await stop();
  client.destroy();
  return [...found.values()];
}

/** How one receive of a job message ended, from the worker processes' report lines. */
type ReceiveEnd = 'deleted' | 'failed' | 'killed' | 'unanswered';

/** A dead-lettered message with how each of its receives ended. */
export interface DeadLetterAccount extends DeadLetter {
  /**
   * Each receive of the message the report names, in order: deleted (or killed with its delete on
   * the wire), answered as failed by its handler, left by a process the test killed, or left by a
   * process that stopped on its own.
   */
  receives: ReceiveEnd[];
  /**
   * Receives of the message's queue whose messages the report cannot name: the process was killed
   * while the receive was on the wire, or the receive failed or was aborted after the server may
   * have handed messages out. Each could have been one more receive of this message.
   */
  unnamed: number;
}

/** A job message as the report names it, with how each of its receives ended. */
export interface JobAccount {
  queue: string;
  messageId: string;
  stage: string;
  artifactId: string;
  receives: ReceiveEnd[];
}

/** What the worker processes reported about the stack's job messages (SPEC-Q-874). */
export interface JobLedger {
  /** Each dead-lettered message given, with how each of its receives ended. */
  accounts: DeadLetterAccount[];
  /** Job messages sent and never deleted: still in a queue (visible or in flight) or a DLQ. */
  unanswered: JobAccount[];
  /** Job messages whose handler answered more than `ATTEMPT_LIMIT - 1` receives as failed. */
  overRetried: JobAccount[];
  /** The message whose receives kills ended most often, and how often. */
  mostKilled: MostKilled | undefined;
}

/**
 * SPEC-Q-874: what the worker processes reported (`worker-child.ts`, `sqs-*` lines) about every
 * job message they sent and received. A receive by a process in `killed` that was neither deleted
 * nor answered as failed ended in the kill.
 * - `unanswered`: each message an engine sent must be deleted by a handler that answered it, so
 *   none is left in a queue, visible or in flight, or in a DLQ. Schedule ticks are not named when
 *   sent (they go through the runtime's own queue) and are not covered.
 * - `overRetried`: the engine fails a receive for a retry at most `ATTEMPT_LIMIT - 1` times and
 *   answers the next one; kills only make it give up sooner. A message failed more often than that
 *   is retried past the attempt limit, or failed by a path with no limit (a lease or run-check
 *   error), whatever the queues' `maxReceiveCount`.
 */
export async function readJobLedger(
  stack: ChaosStack,
  killed: ReadonlySet<number>,
  letters: readonly DeadLetter[] = [],
): Promise<JobLedger> {
  const text = await readFile(reportFile(stack), 'utf8').catch(() => '');
  type Receive = {
    pid: number;
    seq: number;
    id: string;
    queue: string;
    stage: string;
    artifactId: string;
    deleted: boolean;
    deleting: boolean;
    failed: boolean;
  };
  const receives: Receive[] = [];
  const sent = new Map<string, { queue: string; stage: string; artifactId: string }>();
  const started = new Map<string, { pid: number; queue: string }>();
  const ended = new Set<string>();
  const lost: string[] = [];
  const at = (pid: number, seq: number) => `${pid}/${seq}`;
  const find = (pid: number, seq: number, id: string) =>
    receives.find((r) => r.pid === pid && r.seq === seq && r.id === id);
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const r = JSON.parse(line) as Record<string, unknown>;
    const pid = Number(r.pid);
    const seq = Number(r.seq);
    if (r.op === 'sqs-sent') {
      for (const m of r.messages as { id: string; stage?: string; artifactId?: string }[]) {
        sent.set(m.id, {
          queue: String(r.queue),
          stage: String(m.stage),
          artifactId: String(m.artifactId),
        });
      }
    }
    if (r.op === 'sqs-receive-start') started.set(at(pid, seq), { pid, queue: String(r.queue) });
    if (r.op === 'sqs-receive') {
      ended.add(at(pid, seq));
      for (const m of r.messages as { id: string; stage?: string; artifactId?: string }[]) {
        receives.push({
          pid,
          seq,
          id: m.id,
          queue: String(r.queue),
          stage: String(m.stage),
          artifactId: String(m.artifactId),
          deleted: false,
          deleting: false,
          failed: false,
        });
      }
    }
    if (r.op === 'sqs-receive-lost') {
      ended.add(at(pid, seq));
      lost.push(String(r.queue));
    }
    if (r.op === 'sqs-handled') {
      for (const id of r.failed as string[]) {
        const found = find(pid, seq, id);
        if (found !== undefined) found.failed = true;
      }
    }
    if (r.op === 'sqs-delete-start') {
      for (const d of r.deleting as { seq: number; id: string }[]) {
        const found = find(pid, d.seq, d.id);
        if (found !== undefined) found.deleting = true;
      }
    }
    if (r.op === 'sqs-deleted') {
      for (const d of r.deleted as { seq: number; id: string }[]) {
        const found = find(pid, d.seq, d.id);
        if (found !== undefined) found.deleted = true;
      }
    }
  }
  const unnamedOf = (queue: string) =>
    lost.filter((q) => q === queue).length +
    [...started.entries()].filter(
      ([key, s]) => s.queue === queue && !ended.has(key) && killed.has(s.pid),
    ).length;
  const endOf = (r: Receive): ReceiveEnd => {
    if (r.deleted) return 'deleted';
    if (r.failed) return 'failed';
    // Answered, and killed with its delete on the wire: deleted or delivered again.
    if (r.deleting && killed.has(r.pid)) return 'deleted';
    return killed.has(r.pid) ? 'killed' : 'unanswered';
  };
  const accounts = letters.map((letter) => ({
    ...letter,
    receives: receives.filter((r) => r.id === letter.messageId).map(endOf),
    unnamed: unnamedOf(letter.queue),
  }));
  const byMessage = new Map<string, MostKilled>();
  for (const r of receives.filter((x) => endOf(x) === 'killed')) {
    const seen = byMessage.get(r.id) ?? {
      queue: r.queue,
      stage: r.stage,
      messageId: r.id,
      killed: 0,
    };
    byMessage.set(r.id, { ...seen, killed: seen.killed + 1 });
  }
  const mostKilled = [...byMessage.values()].sort((a, b) => b.killed - a.killed)[0];
  const jobOf = (messageId: string, job: { queue: string; stage: string; artifactId: string }) => ({
    ...job,
    messageId,
    receives: receives.filter((r) => r.id === messageId).map(endOf),
  });
  const unanswered = [...sent.entries()]
    .map(([id, job]) => jobOf(id, job))
    .filter((j) => !j.receives.includes('deleted'));
  const failedOf = new Map<string, Receive>();
  const failures = new Map<string, number>();
  for (const r of receives.filter((x) => x.failed)) {
    failures.set(r.id, (failures.get(r.id) ?? 0) + 1);
    failedOf.set(r.id, r);
  }
  const overRetried = [...failures.entries()]
    .filter(([, n]) => n > ATTEMPT_LIMIT - 1)
    .map(([id]) => {
      const r = failedOf.get(id) as Receive;
      return jobOf(
        id,
        sent.get(id) ?? { queue: r.queue, stage: r.stage, artifactId: r.artifactId },
      );
    });
  return { accounts, unanswered, overRetried, mostKilled };
}

/**
 * Waits, with the worker running, until every job message the processes sent has been answered
 * (`readJobLedger`), then returns the ledger. On a timeout it throws, naming what is left. The
 * bound covers a job that waits out its visibility timeout before its redelivery is answered.
 */
export async function drainJobs(
  worker: ChaosWorker,
  stack: ChaosStack,
  killed: ReadonlySet<number>,
): Promise<void> {
  const visibilityMs = Number(stack.env.SPUR_QUEUE_VISIBILITY_SECONDS) * 1000;
  await settle(
    worker,
    async () => ((await readJobLedger(stack, killed)).unanswered.length === 0 ? true : undefined),
    2 * visibilityMs + 60_000,
  ).catch(async (error: unknown) => {
    const { unanswered } = await readJobLedger(stack, killed);
    throw new Error(`${String(error)}: job messages never answered: ${JSON.stringify(unanswered)}`);
  });
}

/** What became of the files that source-delete kills left in the inbound folder. */
export interface SourceKills {
  /** The file each source-delete kill left behind, in order. */
  left: string[];
  /** Of those, the files no later receive got as far as the duplicate check for. */
  notReceivedAgain: string[];
  /**
   * Later receives of a file into the artifact it already had: the poll job of the killed
   * process delivered again goes on in its run, and a run's root id is the same for every repeat
   * (`receivedArtifactId`), so the file is not a new, refused root.
   */
  repeats: number;
}

/**
 * A file a source-delete kill left behind must be received again by a later process: as a new
 * root refused as a duplicate (REQ-CH-003), or, on the poll path, as a repeat of its own run.
 */
export async function sourceKills(stack: ChaosStack): Promise<SourceKills> {
  const text = await readFile(reportFile(stack), 'utf8').catch(() => '');
  const lines = text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const left: { filename: string; at: number }[] = [];
  const seenIds = new Set<string>();
  let repeats = 0;
  lines.forEach((r, at) => {
    const point = r.point as { at?: string } | undefined;
    if (r.op === 'trapped' && point?.at === 'source')
      left.push({ filename: String(r.filename), at });
    if (r.op === 'inbound-seen') {
      const id = String(r.artifactId);
      const after = left.some((l) => l.filename === r.filename && l.at < at);
      if (after && seenIds.has(id)) repeats += 1;
      seenIds.add(id);
    }
  });
  const notReceivedAgain = left
    .filter(({ filename, at }) =>
      lines.every((r, i) => i <= at || r.op !== 'inbound-seen' || r.filename !== filename),
    )
    .map((l) => l.filename);
  return { left: left.map((l) => l.filename), notReceivedAgain, repeats };
}

/** The message whose receives kills ended most often in a run, and how often. */
export interface MostKilled {
  queue: string;
  stage: string;
  messageId: string;
  killed: number;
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
  // Nothing is killed here: every job sent, repeats included, must be answered (SPEC-Q-874).
  const none = new Set<number>();
  await drainJobs(worker, stack, none);
  await worker.stop();
  const ledger = await readJobLedger(stack, none);
  return {
    outcomes,
    outputs: await outboundHashes(stack),
    report: await readReport(stack),
    deadLettered: await deadLettered(stack),
    unanswered: ledger.unanswered,
    overRetried: ledger.overRetried,
  };
}
