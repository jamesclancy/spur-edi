// The worker process of the chaos suite (WP-608b deliverable 1), started by `child.ts` with its
// plan in `CHAOS_CHILD_VARIABLE`. It is the `pnpm dev` worker (`startLocalWorker`, REQ-ARC-005) on
// the compose stack, with test adapters around the real ones and nothing else (Q-705, AC6):
// - a write meter under the tracking store that appends each write's units to a file at once, so
//   the units of a process killed with SIGKILL are counted too (REQ-TRK-002);
// - a queue that sends every job two or three times (NFR-09), or a trap that stops this process at
//   one adapter call and tells the test, which kills it there (NFR-08, Q-257);
// - a clock ahead of the wall clock by the plan's offset; a delayed send moves it on by its delay
//   and goes out at once, so a restart finds the leases of the killed process expired without the
//   test waiting minutes of real time (REQ-ENG-003, REQ-ENG-005);
// - a check on every delete of an inbound file that its bytes were stored first (NFR-08).
// It logs ids and counts only, never payload.

import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import {
  createDocumentClient,
  createLocalDynamoClient,
  createLocalSqsClient,
  DynamoItemTable,
  localQueueUrls,
  parseLocalStackEnv,
  SqsJobConsumer,
  SqsJobQueue,
} from '@spur/adapters-aws';
import type { Stage } from '@spur/domain';
import type { Clock, JobHandler, JobQueue, QueueName, TrackingStore } from '@spur/ports';
import { createTrackingStore, type ItemTable, WriteMeter } from '@spur/tracking';
import { buildLocalRuntime, startLocalWorker } from '../../src/local/index.ts';
import { CHAOS_CHILD_VARIABLE, childPlanSchema, type KillPoint } from './plan.ts';

const plan = childPlanSchema.parse(JSON.parse(process.env[CHAOS_CHILD_VARIABLE] ?? ''));
const record = (line: Record<string, unknown>) =>
  appendFileSync(plan.reportFile, `${JSON.stringify(line)}\n`);
const quiet = { info() {}, warn() {}, error() {} };

/** The wall clock plus an offset that only grows; each change is reported. */
class OffsetClock implements Clock {
  offsetMs = plan.clockOffsetMs;
  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }
  advance(seconds: number): void {
    this.offsetMs += seconds * 1000;
    record({ op: 'clock', offsetMs: this.offsetMs });
  }
}
const clock = new OffsetClock();

// NFR-08: the hashes of inbound objects stored by this process and the processes before it (a
// restarted process may finish a receive a killed one stored), and a check on every delete of a
// file in the inbound folder that its bytes are among them. `localdir` deletes through
// `node:fs/promises`, whose named exports follow this object once synced.
const stored = new Set<string>(
  readFileSync(plan.reportFile, { encoding: 'utf8', flag: 'a+' })
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { op?: string; hash?: string })
    .flatMap((r) => (r.op === 'stored' && r.hash !== undefined ? [r.hash] : [])),
);
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const unlink = fsp.unlink;
fsp.unlink = async (path) => {
  const name = String(path);
  if (name.startsWith(`${plan.inbound}/`)) {
    const ok = stored.has(sha(readFileSync(name)));
    // After the receive commit, before the source goes: a restart receives the file again.
    if (ok) await trap({ at: 'source', when: 'delete' }, { filename: basename(name) });
    record({ op: 'source-removed', stored: ok });
  }
  return unlink(path);
};
syncBuiltinESMExports();

let trapped = 0;
/**
 * Stops here for good when `point` is the plan's kill point, after telling the test. The report
 * names the point and `detail` (the file a source-delete kill left behind).
 */
async function trap(point: KillPoint, detail: Record<string, string> = {}): Promise<void> {
  const kill = plan.kill;
  if (kill === undefined || JSON.stringify(kill.point) !== JSON.stringify(point)) return;
  trapped += 1;
  if (trapped !== kill.nth) return;
  record({ op: 'trapped', pid: process.pid, point, ...detail });
  process.send?.({ op: 'trapped' });
  await new Promise(() => {});
}

const runtime = await buildLocalRuntime('local', plan.env, { logger: quiet, clock });
const { adapters } = runtime;

// REQ-TRK-002: the tracking store over a metered table; channel state written by polls is apart.
const stack = parseLocalStackEnv(plan.env);
const meter = new WriteMeter(
  new DynamoItemTable({
    tableName: stack.SPUR_DYNAMODB_TABLE,
    client: createDocumentClient(createLocalDynamoClient(stack)),
  }),
);
const writes =
  <A extends unknown[], R>(run: (...args: A) => Promise<R>) =>
  async (...args: A): Promise<R> => {
    try {
      return await run(...args);
    } finally {
      record({ op: 'units', units: meter.units });
      meter.reset();
    }
  };
const table: ItemTable = {
  get: (key) => meter.get(key),
  transactGet: (keys) => meter.transactGet(keys),
  query: (request) => meter.query(request),
  queryIndex: (request) => meter.queryIndex(request),
  scanPrefix: (request) => meter.scanPrefix(request),
  put: writes((item, condition) => meter.put(item, condition)),
  update: writes((key, changes, condition) => meter.update(key, changes, condition)),
  delete: writes((key, condition) => meter.delete(key, condition)),
  batchWrite: writes((items) => meter.batchWrite(items)),
  transact: writes((ops) => meter.transact(ops)),
};
const tracking: TrackingStore = createTrackingStore({ table, clock });

// The trap points: a lease taken at a stage, children written, a send, a stage completed.
const leased = new Map<string, Stage>();
const takeLease = tracking.takeLease.bind(tracking);
tracking.takeLease = async (tenantId, id, expect, seconds) => {
  const artifact = await takeLease(tenantId, id, expect, seconds);
  if (artifact !== null) {
    leased.set(id, expect.stage);
    await trap({ at: 'lease', stage: expect.stage });
  }
  return artifact;
};
const completeStage = tracking.completeStage.bind(tracking);
tracking.completeStage = async (tenantId, id, result) => {
  const stage = leased.get(id);
  if (stage !== undefined) await trap({ at: 'complete', stage });
  return completeStage(tenantId, id, result);
};
const createArtifact = tracking.createArtifact.bind(tracking);
tracking.createArtifact = async (tenantId, artifact) => {
  const root = artifact.kind === 'file' && artifact.direction === 'in';
  // A kill after the store's write and before its answer leaves a root no `root` line names.
  if (root) record({ op: 'root-intent', id: artifact.id, filename: artifact.filename });
  const created = await createArtifact(tenantId, artifact);
  if (root) record({ op: 'root', id: created.id, filename: created.filename });
  return created;
};
// Each receive of a file that got as far as its duplicate check: a new root or a repeat of one.
const recordInboundSeen = tracking.recordInboundSeen.bind(tracking);
tracking.recordInboundSeen = async (tenantId, seen) => {
  const result = await recordInboundSeen(tenantId, seen);
  record({ op: 'inbound-seen', artifactId: seen.artifactId, filename: seen.filename });
  return result;
};
adapters.tracking = tracking;

const put = adapters.blobs.put.bind(adapters.blobs);
adapters.blobs.put = async (key, body, meta) => {
  const inbound = key.includes('/in/') && body instanceof Uint8Array;
  if (inbound) await trap({ at: 'store', when: 'before' });
  const ref = await put(key, body, meta);
  if (inbound) {
    const hash = sha(body);
    stored.add(hash);
    record({ op: 'stored', hash });
    await trap({ at: 'store', when: 'after' });
  }
  return ref;
};

// SPEC-Q-874: every job message sent, each receive of it, its handler's verdict and its delete,
// by this process's pid, so the test can tell that every job was answered and which receives a
// kill left without an answer. The worker's queue and consumer are the product `SqsJobQueue` and
// `SqsJobConsumer` on a client of its own whose `send` reports what it sees; the handlers report
// their failed ids. Ids, stages and receive counts only. Schedule ticks (the scheduled poll) go
// through the runtime's own queue and are not named when sent.
const sqs = createLocalSqsClient(stack);
const queueUrls = localQueueUrls(stack);
const queueOf = new Map(Object.entries(queueUrls).map(([name, url]) => [url, name]));
/** The receive (`seq`) each delivered receipt handle came from, and its message id. */
const receipts = new Map<string, { seq: number; id: string }>();
/** The last receive of each queue: its loop hands that batch to the handler next. */
const lastSeq = new Map<string, number>();
let receiveSeq = 0;
interface SqsCall {
  constructor: { name: string };
  input: Record<string, unknown>;
}
interface SqsMessage {
  MessageId?: string;
  ReceiptHandle?: string;
  Body?: string;
  Attributes?: Record<string, string>;
}
// The SDK's overloaded `send` is called here with the commands the consumer builds; only their
// class names and plain `input` and output fields are read.
const sqsSend = sqs.send.bind(sqs) as unknown as (
  command: SqsCall,
  options?: unknown,
) => Promise<Record<string, unknown>>;
const jobOf = (body: string | undefined): { artifactId?: string; stage?: string } => {
  try {
    const job = JSON.parse(body ?? '') as { artifactId?: unknown; stage?: unknown };
    return { artifactId: String(job.artifactId), stage: String(job.stage) };
  } catch {
    return {};
  }
};
(sqs as unknown as { send: typeof sqsSend }).send = async (command, options) => {
  const kind = command.constructor.name;
  const queue = queueOf.get(String(command.input.QueueUrl)) ?? 'unknown';
  if (kind === 'ReceiveMessageCommand') {
    const seq = ++receiveSeq;
    record({ op: 'sqs-receive-start', pid: process.pid, queue, seq });
    let out: Record<string, unknown>;
    try {
      out = await sqsSend(command, options);
    } catch (error) {
      // An aborted long poll (the worker stopping) may have taken messages it never returns.
      record({ op: 'sqs-receive-lost', pid: process.pid, queue, seq });
      throw error;
    }
    const messages = ((out.Messages as SqsMessage[] | undefined) ?? []).map((m) => {
      const id = m.MessageId ?? '';
      receipts.set(m.ReceiptHandle ?? '', { seq, id });
      return {
        id,
        receiveCount: Number(m.Attributes?.ApproximateReceiveCount ?? 0),
        ...jobOf(m.Body),
      };
    });
    lastSeq.set(queue, seq);
    record({ op: 'sqs-receive', pid: process.pid, queue, seq, messages });
    return out;
  }
  if (kind === 'DeleteMessageBatchCommand') {
    // A process killed with this delete on the wire may or may not have deleted these.
    const entries = (command.input.Entries as { ReceiptHandle: string }[]) ?? [];
    const deleting = entries.flatMap((e) => {
      const r = receipts.get(e.ReceiptHandle);
      return r === undefined ? [] : [r];
    });
    record({ op: 'sqs-delete-start', pid: process.pid, queue, deleting });
  }
  const out = await sqsSend(command, options);
  if (kind === 'SendMessageBatchCommand') {
    const entries = (command.input.Entries as { Id: string; MessageBody: string }[]) ?? [];
    const bodies = new Map(entries.map((e) => [e.Id, e.MessageBody]));
    const sent = ((out.Successful as { Id?: string; MessageId?: string }[] | undefined) ?? []).map(
      (m) => ({ id: m.MessageId ?? '', ...jobOf(bodies.get(m.Id ?? '')) }),
    );
    record({ op: 'sqs-sent', pid: process.pid, queue, messages: sent });
  }
  if (kind === 'DeleteMessageBatchCommand') {
    const entries = (command.input.Entries as { Id: string; ReceiptHandle: string }[]) ?? [];
    const failed = new Set(((out.Failed as { Id?: string }[] | undefined) ?? []).map((f) => f.Id));
    const deleted = entries
      .filter((e) => !failed.has(e.Id))
      .flatMap((e) => {
        const r = receipts.get(e.ReceiptHandle);
        return r === undefined ? [] : [r];
      });
    record({ op: 'sqs-deleted', pid: process.pid, queue, deleted });
  }
  return out;
};
// The engine's sends go through the same client, so each job message is named when it is sent.
const inner: JobQueue = new SqsJobQueue({ client: sqs, queueUrls });
const send = inner.send.bind(inner);
let duplicated = 0;
adapters.queue = {
  async send(name, jobs, opts) {
    const delay = opts?.delaySeconds ?? 0;
    if (delay > 0) clock.advance(delay);
    // NFR-09: every job two times, every third send's jobs three times.
    const copies = plan.duplicate ? 2 + (duplicated++ % 3 === 0 ? 1 : 0) : 1;
    for (let i = 0; i < copies; i++) await send(name, jobs);
    record({ op: 'sent', count: jobs.length, repeats: (copies - 1) * jobs.length });
    await trap({ at: 'send', queue: name });
  },
};

const consumer = new SqsJobConsumer({
  client: sqs,
  queueUrls,
  waitTimeSeconds: stack.SPUR_SQS_WAIT_SECONDS,
});
adapters.consumer = {
  start: (handlers) =>
    consumer.start(
      Object.fromEntries(
        Object.entries(handlers).map(([queue, handler]) => [
          queue,
          (async (batch) => {
            const seq = lastSeq.get(queue) ?? 0;
            let failed: string[];
            try {
              failed = await handler(batch);
            } catch (error) {
              failed = batch.map((j) => j.messageId);
              record({ op: 'sqs-handled', pid: process.pid, queue, seq, failed });
              throw error;
            }
            record({ op: 'sqs-handled', pid: process.pid, queue, seq, failed });
            return failed;
          }) satisfies JobHandler,
        ]),
      ) as Record<QueueName, JobHandler>,
    ),
};

const worker = await startLocalWorker(plan.env, {
  runtime,
  log: quiet,
  metrics: () => {},
  publishSnapshots: async () => {},
  housekeeping: false,
});

process.on('message', (message: { op?: string; id?: number }) => {
  if (message.op === 'housekeeping') {
    worker.housekeeping.every15m().then(
      () => process.send?.({ op: 'done', id: message.id }),
      () => process.send?.({ op: 'done', id: message.id, failed: true }),
    );
  } else if (message.op === 'stop') {
    void worker.stop().finally(() => process.exit(0));
  }
});
process.on('disconnect', () => process.exit(0));
process.send?.({ op: 'ready' });
