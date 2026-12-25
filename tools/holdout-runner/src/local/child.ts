import { type ChildProcess, fork } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { StubMdnMode } from '@spur/channels';
import type { Artifact } from '@spur/ports';
import { z } from 'zod';
import type { TenantWorker } from './target.ts';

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
}

/** A worker in a child process. */
export interface ChildWorker extends TenantWorker {
  readonly pid: number | undefined;
  kill(): Promise<void>;
  setAs2Mdn(modes: Readonly<Record<string, StubMdnMode>>): Promise<void>;
}

/**
 * The AS2 stub MDN modes by connector id a worker child starts with, as JSON (WP-314n). Read by
 * `worker-child.ts` only, never by the product.
 */
export const AS2_MDN_VARIABLE = 'SPUR_HOLDOUT_AS2_MDN';

const fromChild = z.discriminatedUnion('op', [
  z.object({ op: z.literal('ready') }),
  z.object({ op: z.literal('failed'), reason: z.string() }),
  z.object({ op: z.literal('artifacts'), id: z.number(), artifacts: z.array(z.unknown()) }),
  z.object({ op: z.literal('error'), id: z.number(), reason: z.string() }),
  z.object({ op: z.literal('mdn-set'), id: z.number() }),
]);
const logLine = z.looseObject({ level: z.string(), event: z.string() });

/** Messages the runner sends; `worker-child.ts` reads them. */
export type ToChild =
  | { op: 'artifacts'; id: number }
  | { op: 'stop' }
  | { op: 'mdn'; id: number; modes: Record<string, StubMdnMode> };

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
  const child: ChildProcess = fork(script, [tenantId], {
    env,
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
  const pending = new Map<number, { resolve(a: Artifact[]): void; reject(e: Error): void }>();
  const mdnCalls = new Map<number, { resolve(): void; reject(e: Error): void }>();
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
    else if (m.op === 'mdn-set') {
      mdnCalls.get(m.id)?.resolve();
      mdnCalls.delete(m.id);
    } else {
      const call = pending.get(m.id);
      pending.delete(m.id);
      if (m.op === 'artifacts') call?.resolve(m.artifacts as Artifact[]);
      else call?.reject(new Error(`reading artifacts failed: ${m.reason}`));
    }
  });
  child.once('error', (error) => failed(error));
  void exited.then(() => {
    failed(new Error('the worker exited'));
    for (const call of [...pending.values(), ...mdnCalls.values()])
      call.reject(new Error('the worker exited'));
    pending.clear();
    mdnCalls.clear();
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
  return {
    pid: child.pid,
    artifacts() {
      const id = nextId++;
      return new Promise<Artifact[]>((resolve, reject) => {
        if (!child.connected) return reject(new Error('the worker exited'));
        pending.set(id, { resolve, reject });
        child.send({ op: 'artifacts', id } satisfies ToChild);
      });
    },
    /** WP-314n `fault: worker`: SIGKILL, as a crash would; jobs in flight are left as they are. */
    kill,
    setAs2Mdn(modes) {
      const id = nextId++;
      return new Promise<void>((resolve, reject) => {
        if (!child.connected) return reject(new Error('the worker exited'));
        mdnCalls.set(id, { resolve, reject });
        child.send({ op: 'mdn', id, modes: { ...modes } } satisfies ToChild);
      });
    },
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
