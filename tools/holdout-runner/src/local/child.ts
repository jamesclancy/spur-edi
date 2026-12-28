import { type ChildProcess, fork } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { ChannelHealth, StubMdnMode } from '@spur/channels';
import { isSpurError } from '@spur/domain';
import type { Job, QueueName } from '@spur/ports';
import { z } from 'zod';
import type { Hold } from '../clock.ts';
import type { TenantWorker, WorkerArtifact, WorkerRun } from './target.ts';

// The runner side of the worker child process (WP-314k deliverable 3): `worker-child.ts` runs
// `startLocalWorker` for one tenant and answers over IPC. In a process of its own, a fault step
// (WP-314n) can kill it as a crash would, and a clock step (WP-314o) moves only its clock.

/** One log line of the worker: `{ level, event, ...fields }`, ids only, never payload. */
export type WorkerLogLine = Record<string, unknown> & { level: string; event: string };

export interface SpawnOptions {
  /** Default `worker-child.ts` beside this file. */
  script?: string | URL;
  /** Each log line the worker writes. Default: none kept. */
  onLog?: (line: WorkerLogLine) => void;
  /** How long the worker may take to start. Default 120 s. */
  startTimeoutMs?: number;
  /** How long a stop may take before the process is killed. Default 30 s. */
  stopTimeoutMs?: number;
  /** The scenario clock's advance the worker starts with, in ms (WP-314o). Default 0. */
  clockOffsetMs?: number;
  /**
   * Takes the delayed sends the worker hands over (WP-314o); the worker's send resolves once this
   * does. Without it, a delayed send fails in the worker.
   */
  onHold?: Hold;
}

/** A worker in a child process. */
export interface ChildWorker extends TenantWorker {
  readonly pid: number | undefined;
  kill(): Promise<void>;
  setAs2Mdn(modes: Readonly<Record<string, StubMdnMode>>): Promise<void>;
  setClockOffset(offsetMs: number): Promise<void>;
  housekeeping(): Promise<void>;
}

/**
 * The AS2 stub MDN modes by connector id a worker child starts with, as JSON (WP-314n). Read by
 * `worker-child.ts` only, never by the product.
 */
export const AS2_MDN_VARIABLE = 'SPUR_HOLDOUT_AS2_MDN';

/**
 * The clock offset a worker child starts with, in ms (WP-314o). Read by `worker-child.ts` only,
 * never by the product (CR-037 decision point 2).
 */
export const CLOCK_OFFSET_VARIABLE = 'SPUR_HOLDOUT_CLOCK_OFFSET_MS';

/** A short identifier only: a code with any other text is left out of the log. */
const CODE = /^[A-Za-z0-9_.-]{1,40}$/;

/** The `code` of an error (pg's SQLSTATE, Node's errno name), or of its cause (drizzle wraps). */
function codeOf(error: unknown): string | undefined {
  for (let at = error, depth = 0; at instanceof Error && depth < 2; at = at.cause, depth++) {
    const code = (at as { code?: unknown }).code;
    if (typeof code === 'string' && CODE.test(code)) return code;
  }
  return undefined;
}

/**
 * The log fields of a failure in the worker child: the catalogue code of a Spur error, else the
 * error's name and its driver `code` when it has one (WP-717, review of #305). Never the message:
 * it can quote configuration values or payload.
 */
export function failureOf(error: unknown): { error: string; code?: string } {
  if (isSpurError(error)) return { error: error.code };
  if (!(error instanceof Error)) return { error: 'unknown' };
  const code = codeOf(error);
  return code === undefined ? { error: error.name } : { error: error.name, code };
}

/** The failure as one short reason for the runner's messages, for example `Error ECONNREFUSED`. */
export function reasonOf(error: unknown): string {
  const { error: name, code } = failureOf(error);
  return code === undefined ? name : `${name} ${code}`;
}

const QUEUES = ['ingest', 'process', 'flush', 'deliver'] as const satisfies readonly QueueName[];

const fromChild = z.discriminatedUnion('op', [
  z.object({ op: z.literal('ready') }),
  z.object({ op: z.literal('failed'), reason: z.string() }),
  z.object({ op: z.literal('artifacts'), id: z.number(), artifacts: z.array(z.unknown()) }),
  // WP-314h: the answer to a runs or health read.
  z.object({ op: z.literal('result'), id: z.number(), value: z.unknown() }),
  z.object({ op: z.literal('error'), id: z.number(), reason: z.string() }),
  z.object({ op: z.literal('mdn-set'), id: z.number() }),
  z.object({ op: z.literal('done'), id: z.number() }),
  z.object({
    op: z.literal('hold'),
    id: z.number(),
    queue: z.enum(QUEUES),
    jobs: z.array(z.unknown()),
    delaySeconds: z.number().positive(),
  }),
]);
const logLine = z.looseObject({ level: z.string(), event: z.string() });

/** Messages the runner sends; `worker-child.ts` reads them. */
export type ToChild =
  | { op: 'artifacts'; id: number; events?: boolean }
  | { op: 'runs'; id: number }
  | { op: 'health'; id: number; channelIds: string[] }
  | { op: 'stop' }
  | { op: 'mdn'; id: number; modes: Record<string, StubMdnMode> }
  | { op: 'clock'; id: number; offsetMs: number }
  | { op: 'housekeeping'; id: number }
  | { op: 'held'; id: number; ok: boolean };

/**
 * Starts the worker of `tenantId` in a child Node process with `env` (the scenario's environment)
 * and resolves once it runs. Its standard output carries its log lines, its standard error is
 * dropped unless it is a log line too.
 */
export async function spawnWorker(
  env: Record<string, string | undefined>,
  tenantId: string,
  options: SpawnOptions = {},
): Promise<ChildWorker> {
  const script = options.script ?? new URL('./worker-child.ts', import.meta.url);
  const offset = options.clockOffsetMs ?? 0;
  const child: ChildProcess = fork(script, [tenantId], {
    env: offset === 0 ? env : { ...env, [CLOCK_OFFSET_VARIABLE]: String(offset) },
    // Not the parent's flags (a test runner's loaders): Node runs the TypeScript entry itself.
    execArgv: [],
    serialization: 'advanced',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  for (const stream of [child.stdout, child.stderr]) {
    if (stream === null) continue;
    createInterface({ input: stream }).on('line', (text) => {
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        return;
      }
      const parsed = logLine.safeParse(value);
      if (parsed.success) options.onLog?.(parsed.data as WorkerLogLine);
    });
  }

  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('exit', () => resolve());
  });
  const pending = new Map<
    number,
    { what: string; resolve(value: unknown): void; reject(e: Error): void }
  >();
  let ready!: () => void;
  let failed!: (error: Error) => void;
  const started = new Promise<void>((resolve, reject) => {
    ready = resolve;
    failed = reject;
  });
  child.on('message', (message: unknown) => {
    const parsed = fromChild.safeParse(message);
    if (!parsed.success) return;
    const m = parsed.data;
    if (m.op === 'ready') ready();
    else if (m.op === 'failed') failed(new Error(`the worker did not start: ${m.reason}`));
    else if (m.op === 'hold') {
      // WP-314o: a delayed send, held by the runner; the worker's send waits for the answer.
      const hold: Hold =
        options.onHold ?? (() => Promise.reject(new Error('no holder for delayed sends')));
      hold(m.queue, m.jobs as Job[], m.delaySeconds)
        .then(
          () => true,
          () => false,
        )
        .then((ok) => {
          if (child.connected) child.send({ op: 'held', id: m.id, ok } satisfies ToChild);
        });
    } else {
      const entry = pending.get(m.id);
      pending.delete(m.id);
      if (entry === undefined) return;
      if (m.op === 'artifacts') entry.resolve(m.artifacts);
      else if (m.op === 'result') entry.resolve(m.value);
      else if (m.op === 'done' || m.op === 'mdn-set') entry.resolve(undefined);
      else entry.reject(new Error(`${entry.what} failed: ${m.reason}`));
    }
  });
  child.once('error', (error) => failed(error));
  void exited.then(() => {
    failed(new Error('the worker exited'));
    for (const entry of pending.values()) entry.reject(new Error('the worker exited'));
    pending.clear();
  });

  const kill = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  };
  const timer = setTimeout(
    () => failed(new Error('the worker did not start in time')),
    options.startTimeoutMs ?? 120_000,
  );
  try {
    await started;
  } catch (error) {
    await kill();
    throw error;
  } finally {
    clearTimeout(timer);
  }

  let nextId = 0;
  let stopping: Promise<void> | undefined;
  const call = <T>(what: string, message: (id: number) => ToChild): Promise<T> => {
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      if (!child.connected) return reject(new Error('the worker exited'));
      pending.set(id, { what, resolve: (v) => resolve(v as T), reject });
      child.send(message(id));
    });
  };
  return {
    pid: child.pid,
    artifacts: (read) =>
      call<WorkerArtifact[]>('reading artifacts', (id) => ({
        op: 'artifacts',
        id,
        ...(read?.events === true ? { events: true } : {}),
      })),
    runs: () => call<WorkerRun[]>('reading runs', (id) => ({ op: 'runs', id })),
    channelHealth: (ids) =>
      call<Record<string, ChannelHealth>>('reading health', (id) => ({
        op: 'health',
        id,
        channelIds: [...ids],
      })),
    /** WP-314n `fault: worker`: SIGKILL, as a crash would; jobs in flight are left as they are. */
    kill,
    setAs2Mdn: (modes) =>
      call<void>('setting the MDN mode', (id) => ({ op: 'mdn', id, modes: { ...modes } })),
    setClockOffset: (offsetMs) =>
      call<void>('setting the clock', (id) => ({ op: 'clock', id, offsetMs })),
    housekeeping: () => call<void>('the housekeeping pass', (id) => ({ op: 'housekeeping', id })),
    stop() {
      stopping ??= (async () => {
        if (child.connected) child.send({ op: 'stop' } satisfies ToChild);
        const late = setTimeout(() => void kill(), options.stopTimeoutMs ?? 30_000);
        await exited;
        clearTimeout(late);
      })();
      return stopping;
    },
  };
}
