// The worker child process of one scenario (WP-314k deliverable 3), as a function of its process
// I/O, so tests can drive it with a stand-in worker (WP-717). `worker-child.ts` runs it with the
// real process: it runs the `pnpm dev` worker for the tenant (REQ-ARC-005), writes its log lines,
// and answers the runner over IPC: artifact reads, clock moves, housekeeping passes, MDN modes and
// stop. Its delayed queue sends go to the runner, which holds them on the scenario clock (WP-314o).

import type { StubMdnMode } from '@spur/channels';
import type { Database } from '@spur/db';
import type { LogSink } from '@spur/engine';
import { z } from 'zod';
import { delayingQueue, OffsetClock } from '../clock.ts';
import { mdnModeOf, mdnModesSchema } from './as2-mdn.ts';
import {
  AS2_MDN_VARIABLE,
  CLOCK_OFFSET_VARIABLE,
  failureOf,
  reasonOf,
  type ToChild,
} from './child.ts';
import type { TenantWorker } from './target.ts';
import { localWorkerStarter, type WorkerStarterOptions } from './worker.ts';

/** What the worker child needs of its process. */
export interface WorkerChildIo {
  env: Record<string, string | undefined>;
  tenantId: string;
  log: LogSink;
  /** Sends one message to the runner; resolves once it is sent, or at once without a runner. */
  send(message: Record<string, unknown>): Promise<void>;
  /** Whether the runner is still connected. */
  connected(): boolean;
  onMessage(handler: (raw: unknown) => void): void;
  onDisconnect(handler: () => void): void;
  exit(code: number): void;
  /** The tenant's database: `SPUR_DATABASE_URL`. */
  openDb(): { db: Database; close(): Promise<void> };
  /** Default `localWorkerStarter`. */
  starter?: (options: WorkerStarterOptions) => (tenantId: string) => Promise<TenantWorker>;
}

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

/** Starts the scenario's worker and answers the runner until it says stop or goes away. */
export async function runWorkerChild(io: WorkerChildIo): Promise<void> {
  const { env, log, send, tenantId } = io;
  // WP-314n `mdn` faults: the modes this scenario's runner set, from the start and then by
  // message; the worker's AS2 stub reads them at each send (Q-590, WP-717).
  let mdnModes: Readonly<Record<string, StubMdnMode>> = (() => {
    try {
      const parsed = mdnModesSchema.safeParse(JSON.parse(env[AS2_MDN_VARIABLE] ?? '{}'));
      return parsed.success ? parsed.data : {};
    } catch {
      return {};
    }
  })();

  // WP-314o: the scenario clock, as far ahead as the runner says, and the delayed sends handed to
  // the runner, each answered over IPC.
  const clock = new OffsetClock(Number(env[CLOCK_OFFSET_VARIABLE] ?? 0) || 0);
  const holds = new Map<number, { resolve(): void; reject(e: Error): void }>();
  let nextHold = 0;
  const hold = (queue: string, jobs: unknown[], delaySeconds: number) =>
    new Promise<void>((resolve, reject) => {
      if (!io.connected()) return reject(new Error('the runner is gone'));
      const id = nextHold++;
      holds.set(id, { resolve, reject });
      void send({ op: 'hold', id, queue, jobs, delaySeconds });
    });

  const db = io.openDb();
  let worker: TenantWorker;
  try {
    worker = await (io.starter ?? localWorkerStarter)({
      env,
      db: db.db,
      log,
      control: { clock, queue: (inner) => delayingQueue(inner, hold) },
      as2MdnMode: mdnModeOf(() => mdnModes),
    })(tenantId);
  } catch (error) {
    await send({ op: 'failed', reason: reasonOf(error) });
    await db.close().catch(() => {});
    io.exit(1);
    return;
  }

  let stopping: Promise<void> | undefined;
  const stop = () => {
    stopping ??= (async () => {
      await worker.stop().catch((error: unknown) => {
        log.error('holdout.worker_stop_failed', failureOf(error));
      });
      await db.close().catch(() => {});
      io.exit(0);
    })();
    return stopping;
  };

  io.onMessage((raw: unknown) => {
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
          log.warn('holdout.housekeeping_failed', { tenantId, ...failureOf(error) });
          return send({ op: 'error', id: m.id, reason: reasonOf(error) });
        },
      );
      return;
    }
    const failed = (error: unknown) => {
      // WP-717 (review of #305): with the driver's `code` (pg, errno) when it has one.
      log.warn('holdout.read_failed', { tenantId, op: m.op, ...failureOf(error) });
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
  io.onDisconnect(() => {
    for (const pending of holds.values()) pending.reject(new Error('the runner is gone'));
    holds.clear();
    void stop();
  });
  await send({ op: 'ready' });
}
