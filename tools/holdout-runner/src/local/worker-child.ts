// The worker child process of one scenario (WP-314k deliverable 3), started by `spawnWorker`
// (child.ts) with the scenario's environment and its tenant id as the only argument. It runs the
// `pnpm dev` worker for that tenant (REQ-ARC-005), writes its log lines as JSON on stdout, and
// answers the runner over IPC: artifact reads, clock moves, housekeeping passes, MDN modes and
// stop. Its delayed queue sends go to the runner, which holds them on the scenario clock (WP-314o).

import type { StubMdnMode } from '@spur/channels';
import { createDbClient } from '@spur/db';
import { isSpurError } from '@spur/domain';
import type { LogSink } from '@spur/engine';
import { z } from 'zod';
import { delayingQueue, OffsetClock } from '../clock.ts';
import { installMdnOverride, type MdnDeps, mdnModesSchema } from './as2-mdn.ts';
import { AS2_MDN_VARIABLE, CLOCK_OFFSET_VARIABLE, type ToChild } from './child.ts';
import type { TenantWorker } from './target.ts';
import { localWorkerStarter } from './worker.ts';

const line =
  (level: string) =>
  (event: string, fields?: Record<string, unknown>): void => {
    process.stdout.write(`${JSON.stringify({ level, event, ...fields })}\n`);
  };
const log: LogSink = { info: line('info'), warn: line('warn'), error: line('error') };

/** The error's catalogue code or name only: a message can quote configuration values. */
const reasonOf = (error: unknown): string =>
  isSpurError(error) ? error.code : error instanceof Error ? error.name : 'unknown';

const send = (message: Record<string, unknown>) =>
  new Promise<void>((resolve) => {
    if (process.send === undefined || !process.connected) return resolve();
    process.send(message, undefined, {}, () => resolve());
  });

const message = z.discriminatedUnion('op', [
  z.object({ op: z.literal('artifacts'), id: z.number(), events: z.boolean().optional() }),
  z.object({ op: z.literal('runs'), id: z.number() }),
  z.object({ op: z.literal('health'), id: z.number(), channelIds: z.array(z.string()) }),
  z.object({ op: z.literal('stop') }),
  z.object({ op: z.literal('mdn'), id: z.number(), modes: mdnModesSchema }),
  z.object({ op: z.literal('clock'), id: z.number(), offsetMs: z.number() }),
  z.object({ op: z.literal('housekeeping'), id: z.number() }),
  z.object({ op: z.literal('held'), id: z.number(), ok: z.boolean() }),
]) satisfies z.ZodType<ToChild>;

// WP-314n `mdn` faults: the modes this scenario's runner set, from the start and then by message.
let mdnModes: Readonly<Record<string, StubMdnMode>> = (() => {
  const parsed = mdnModesSchema.safeParse(JSON.parse(process.env[AS2_MDN_VARIABLE] ?? '{}'));
  return parsed.success ? parsed.data : {};
})();
let startedWith!: (deps: MdnDeps) => void;
installMdnOverride(
  () => mdnModes,
  new Promise<MdnDeps>((resolve) => {
    startedWith = resolve;
  }),
  log,
);

// WP-314o: the scenario clock, as far ahead as the runner says, and the delayed sends handed to
// the runner, each answered over IPC.
const clock = new OffsetClock(Number(process.env[CLOCK_OFFSET_VARIABLE] ?? 0) || 0);
const holds = new Map<number, { resolve(): void; reject(e: Error): void }>();
let nextHold = 0;
const hold = (queue: string, jobs: unknown[], delaySeconds: number) =>
  new Promise<void>((resolve, reject) => {
    if (process.send === undefined || !process.connected) {
      return reject(new Error('the runner is gone'));
    }
    const id = nextHold++;
    holds.set(id, { resolve, reject });
    process.send({ op: 'hold', id, queue, jobs, delaySeconds });
  });

// Ctrl-C in a terminal reaches the whole process group: the runner stops this process itself,
// after the scenario's session has closed.
process.on('SIGINT', () => {});

const tenantId = process.argv[2] ?? '';
const db = createDbClient({
  connectionString: process.env.SPUR_DATABASE_URL ?? '',
  applicationName: 'spur-holdout-worker',
});
let worker: TenantWorker;
try {
  const started = await localWorkerStarter({
    env: process.env,
    db: db.db,
    log,
    control: { clock, queue: (inner) => delayingQueue(inner, hold) },
  })(tenantId);
  startedWith(started.adapters);
  worker = started;
} catch (error) {
  await send({ op: 'failed', reason: reasonOf(error) });
  await db.close().catch(() => {});
  process.exit(1);
}

let stopping: Promise<void> | undefined;
const stop = () => {
  stopping ??= (async () => {
    await worker.stop().catch((error: unknown) => {
      log.error('holdout.worker_stop_failed', { error: reasonOf(error) });
    });
    await db.close().catch(() => {});
    process.exit(0);
  })();
  return stopping;
};

process.on('message', (raw: unknown) => {
  const parsed = message.safeParse(raw);
  if (!parsed.success) return;
  const m = parsed.data;
  if (m.op === 'stop') {
    void stop();
    return;
  }
  if (m.op === 'mdn') {
    mdnModes = m.modes;
    void send({ op: 'mdn-set', id: m.id });
    return;
  }
  if (m.op === 'held') {
    const pending = holds.get(m.id);
    holds.delete(m.id);
    if (m.ok) pending?.resolve();
    else pending?.reject(new Error('the runner did not hold the send'));
    return;
  }
  if (m.op === 'clock') {
    clock.setOffset(m.offsetMs);
    void send({ op: 'done', id: m.id });
    return;
  }
  if (m.op === 'housekeeping') {
    const pass = worker.housekeeping?.() ?? Promise.reject(new Error('no housekeeping'));
    pass.then(
      () => send({ op: 'done', id: m.id }),
      (error: unknown) => {
        log.warn('holdout.housekeeping_failed', { tenantId, error: reasonOf(error) });
        return send({ op: 'error', id: m.id, reason: reasonOf(error) });
      },
    );
    return;
  }
  const failed = (error: unknown) => {
    log.warn('holdout.read_failed', { tenantId, op: m.op, error: reasonOf(error) });
    return send({ op: 'error', id: m.id, reason: reasonOf(error) });
  };
  if (m.op === 'artifacts') {
    worker
      .artifacts(m.events === true ? { events: true } : undefined)
      .then((artifacts) => send({ op: 'artifacts', id: m.id, artifacts }), failed);
    return;
  }
  // WP-314h: runs and channel health through the worker's adapters.
  const read =
    m.op === 'runs'
      ? (worker.runs?.() ?? Promise.reject(new Error('no runs')))
      : (worker.channelHealth?.(m.channelIds) ?? Promise.reject(new Error('no health')));
  read.then((value) => send({ op: 'result', id: m.id, value }), failed);
});
// The runner went away (killed, or its IPC closed): stop rather than run on alone.
process.on('disconnect', () => {
  for (const pending of holds.values()) pending.reject(new Error('the runner is gone'));
  holds.clear();
  void stop();
});
await send({ op: 'ready' });
