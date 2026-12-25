import { MessageChannel, type MessagePort, Worker } from 'node:worker_threads';
import { editypeSchema, SpurError } from '@spur/domain';
import { SANDBOX_PRELUDE } from '@spur/mapping-sdk/sandbox-prelude';
import type {
  HookKind,
  ScriptBundle,
  ScriptHost,
  ScriptInput,
  ScriptLimits,
  ScriptResult,
  ScriptRuntime,
  ScriptSession,
} from '@spur/ports';
import { z } from 'zod';
import { SCRIPT_FILENAME } from '../abi.ts';
import { bootstrapSource, randomState, SEAL_SOURCE } from './bootstrap.ts';
import { type BridgeValue, REJECTED, RunBridge } from './bridge.ts';
import { parseTrackedReads, parseWorkerMessage } from './messages.ts';
import {
  type BridgeFunction,
  type HopReply,
  type HostMessage,
  type RunReport,
  SIGNAL_CPU_MICROS,
  SIGNAL_INTERRUPT,
  SIGNAL_REPLY,
  SIGNAL_SLOTS,
  START_MAPPING,
  type WireValue,
  type WorkerConfig,
} from './protocol.ts';
import { readRecorder } from './reads.ts';
import {
  type CheckedResult,
  checkHookResult,
  checkHookValue,
  checkPreludeResult,
  type ErrorOutcome,
  memoryBreach,
  memoryOutcome,
  thrownLocation,
  thrownOutcome,
} from './result.ts';
import { compiledQuickJs } from './wasm.ts';

/**
 * CPU milliseconds the host's own setup (bootstrap, bridge, prelude, seal) may use before the
 * mapping's `cpuMillis` starts. It only guards against a broken prelude; setup takes about 11 ms.
 */
export const SETUP_CPU_MILLIS = 10_000;

/**
 * Q-237: the least wall-clock milliseconds a run may take past its CPU budget before the host
 * terminates the worker. See `wallClockDeadlineMillis`.
 */
export const WALL_CLOCK_ALLOWANCE_MILLIS = 500;

/**
 * Q-237, Q-288, Q-292: the wall-clock backstop of a mapping with a `cpuMillis` budget, in
 * milliseconds: twice the budget, and at least the budget plus `WALL_CLOCK_ALLOWANCE_MILLIS`. The
 * budget itself is the worker thread's own CPU time (Q-288), which the interrupt handler enforces
 * between bytecode steps; the backstop terminates the worker when a long native call QuickJS cannot
 * interrupt runs on, and leaves a starved thread room to finish on a loaded machine. Time spent
 * awaiting async host reads is not counted (Q-248).
 */
export function wallClockDeadlineMillis(cpuMillis: number): number {
  return Math.max(2 * cpuMillis, cpuMillis + WALL_CLOCK_ALLOWANCE_MILLIS);
}

/**
 * Q-235: megabytes of worker thread stack per megabyte of `stackBytes`. Every QuickJS frame also
 * uses V8's stack (WASM frames, bridge callbacks); measured with quickjs-emscripten 0.32 on
 * Node 24, deep parser recursion needs up to 32 times the QuickJS stack, plain recursion, getters,
 * proxies, `Reflect.apply`, `sort` and `toString` 8 to 16 times. 48 keeps QuickJS's own check first.
 */
export const WORKER_STACK_FACTOR = 48;

/**
 * Q-248 (decided 2026-12-23, option 3): the default for `hostReadTimeoutMillis`, the longest one
 * async host read (counters, state) may stay pending. Past it, `run` rejects with `INTERNAL`
 * (retryable) and the worker is replaced. The `ScriptHost` store clients have their own timeouts.
 */
export const HOST_READ_TIMEOUT_MILLIS = 10_000;

/** How often the host checks the CPU budget and the wall-clock deadline of a running document. */
const TICK_MILLIS = 10;

export interface QuickJsRuntimeOptions {
  /**
   * Monotonic milliseconds for the wall-clock deadlines (Q-237, Q-292) and the setup budget
   * (`SETUP_CPU_MILLIS`). Defaults to `performance.now()`; engine code keeps `Date.now()` out
   * (REQ-CON-006). The mapping's `cpuMillis` is charged with the worker thread's CPU time (Q-288).
   */
  timer?: () => number;
  /**
   * The in-sandbox SDK runtime (the prelude slot, see README). Defaults to `SANDBOX_PRELUDE`, the
   * real `@spur/mapping-sdk` runtime (WP-203).
   */
  prelude?: string;
  /**
   * Q-248: milliseconds one async host read may stay pending before `run` rejects with `INTERNAL`
   * and the worker is replaced. Defaults to `HOST_READ_TIMEOUT_MILLIS` (10 s).
   */
  hostReadTimeoutMillis?: number;
}

/**
 * Test-only hooks for `createQuickJsRuntimeForTests`. Not part of the package's public API: the
 * entry point (index.ts) does not export them, and the package exports map exposes nothing else,
 * so production code cannot load another worker script.
 */
export interface QuickJsTestHooks {
  /** The worker's stack in MB (default: `stackBytes` times `WORKER_STACK_FACTOR`). */
  workerStackMb?: number;
  /** A stand-in worker script, to test the host's handling of a failing worker. */
  workerUrl?: URL;
  /**
   * Q-288: the mapping's CPU milliseconds as the host sees them, given the worker's published
   * thread CPU (the signal slot, in milliseconds). Defaults to that value unchanged.
   */
  cpuSource?: CpuSource;
}

/** Q-288: maps the worker's published thread CPU milliseconds to the value charged. */
export type CpuSource = (threadCpuMillis: number) => number;

const positiveInt = z.number().int().positive();

/**
 * The largest `stackBytes` a session accepts: 4 MB, the largest value measured to work (Q-252,
 * decided 2026-12-24). At 8 MB the worker thread fails at setup and every run ends `INTERNAL`;
 * 1, 2 and 4 MB work. The worker reserves `WORKER_STACK_FACTOR` times this (192 MB of address
 * space at the cap). `open` refuses anything above it with `CONFIG_INVALID` (REQ-CON-003).
 */
export const MAX_STACK_BYTES = 4 * 1024 * 1024;
/** REQ-SCR-003 limits, validated at `open` (REQ-CON-003). */
export const scriptLimitsSchema = z.strictObject({
  memoryBytes: positiveInt,
  cpuMillis: positiveInt,
  stackBytes: positiveInt.max(MAX_STACK_BYTES),
  maxOutputDocuments: z.number().int().nonnegative(),
  maxChainDepth: z.number().int().nonnegative(),
  maxStateWrites: z.number().int().nonnegative(),
});

const bundleSchema = z.object({
  kind: z.enum(['mapping', 'hook']),
  compiledJs: z.string(),
  sourceMap: z.string(),
});
/** `HookFileInfoData` (CR-030); unknown keys are dropped before the hook sees the file. */
const hookFileSchema = z.object({
  editype: editypeSchema,
  messageType: z.string().min(1),
  artifactId: z.string().min(1),
  controlRef: z.string().optional(),
  businessRef: z.string().optional(),
  filenameHint: z.string().optional(),
  templateName: z.string().optional(),
});
const hookSchema = z.object({
  kind: z.enum(['outboundFilename', 'routeFilter', 'envelopeOverride']),
  file: hookFileSchema.optional(),
});
const inputSchema = z.object({
  artifactId: z.string().min(1),
  document: z.object({ editype: editypeSchema, messageType: z.string().min(1) }),
  context: z.object({ route: z.object({ code: z.string() }) }),
  chainDepth: z.number().int().nonnegative(),
  randomSeed: z.string(),
  hook: hookSchema.optional(),
});

/**
 * CR-030 "Limits": a hook makes no documents, chains and state writes, whatever the session's
 * limits; memory, CPU and stack stay as opened.
 */
export function hookLimits(limits: ScriptLimits): ScriptLimits {
  return { ...limits, maxOutputDocuments: 0, maxChainDepth: 0, maxStateWrites: 0 };
}

function check<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const at = parsed.error.issues.map((i) => i.path.map(String).join('.') || '(root)').join(', ');
  throw new SpurError('CONFIG_INVALID', `Invalid ${what} at ${at}`);
}

/**
 * CR-030 "Port": the hook part of a run's input. A hook bundle needs `input.hook`, and a filename
 * hook its `file` (`CONFIG_INVALID`); a mapping bundle given one ends `MAPPING_ERROR` (`'mapping'`).
 */
function hookOf(
  bundle: Pick<ScriptBundle, 'kind'>,
  hook: z.infer<typeof hookSchema> | undefined,
): { kind: HookKind; file?: z.infer<typeof hookFileSchema> } | 'mapping' | undefined {
  if (bundle.kind === 'mapping') return hook === undefined ? undefined : 'mapping';
  if (hook === undefined) {
    throw new SpurError('CONFIG_INVALID', 'Invalid script input at hook: a hook bundle needs it');
  }
  if (hook.kind === 'outboundFilename' && hook.file === undefined) {
    throw new SpurError(
      'CONFIG_INVALID',
      'Invalid script input at hook.file: an outboundFilename hook needs it',
    );
  }
  return hook;
}

/** Script worker threads started and still alive in this process (WP-529 AC2, AC6). */
const workers = { started: 0, live: 0 };
export const workerCounts = (): { started: number; live: number } => ({ ...workers });

const defaultWorkerUrl = new URL(
  import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js',
  import.meta.url,
);

/** The worker's stack: large enough that QuickJS's own `stackBytes` check fires first (Q-235). */
export function workerStackMb(stackBytes: number): number {
  return Math.max(4, Math.ceil((stackBytes / (1024 * 1024)) * WORKER_STACK_FACTOR));
}

/**
 * `ScriptRuntime` on quickjs-emscripten, asyncify release variant (REQ-SCR-002, ADR-004). Each
 * session runs its QuickJS instance in a worker thread that the host terminates when a run passes
 * its wall-clock deadline (REQ-SCR-003, Q-237).
 */
export function createQuickJsRuntime(options: QuickJsRuntimeOptions = {}): ScriptRuntime {
  return createQuickJsRuntimeForTests(options, {});
}

/** `createQuickJsRuntime` with test hooks; only tests import it, from this module. */
export function createQuickJsRuntimeForTests(
  options: QuickJsRuntimeOptions,
  hooks: QuickJsTestHooks,
): ScriptRuntime {
  const timer = options.timer ?? (() => performance.now());
  const prelude = options.prelude ?? SANDBOX_PRELUDE;
  const readTimeout = options.hostReadTimeoutMillis ?? HOST_READ_TIMEOUT_MILLIS;
  check(positiveInt, readTimeout, 'hostReadTimeoutMillis');
  return {
    async open(limits: ScriptLimits): Promise<ScriptSession> {
      check(scriptLimitsSchema, limits, 'script limits');
      const stackMb = hooks.workerStackMb ?? workerStackMb(limits.stackBytes);
      const url = hooks.workerUrl ?? defaultWorkerUrl;
      const cpu = hooks.cpuSource ?? ((millis: number) => millis);
      const session = new QuickJsSession(
        { ...limits },
        { timer, cpu },
        prelude,
        stackMb,
        url,
        readTimeout,
      );
      await session.start();
      return session;
    },
  };
}

/** One session's worker thread and the channels to it. */
interface WorkerHandle {
  worker: Worker;
  replies: MessagePort;
  signal: Int32Array;
  exited: Promise<void>;
}

/** Per-run state on the host. */
interface RunState {
  id: number;
  phase: 'setup' | 'mapping';
  /** The session's shared signal slots (the mapping's thread CPU is in `SIGNAL_CPU_MICROS`). */
  signal: Int32Array;
  /** When the current phase started, on the injected timer. */
  startedAt: number;
  /** CPU milliseconds the current phase may use: `SETUP_CPU_MILLIS`, then `cpuMillis`. */
  budget: number;
  /** Wall-clock milliseconds the current phase may take before the worker is terminated. */
  deadline: number;
  /** Milliseconds of the current phase spent awaiting async host reads, on the injected timer. */
  waitMs: number;
  /** An async host read is in progress: neither budget is charged. */
  waiting: boolean;
  bridge: RunBridge;
  timedOut: boolean;
  settle(result: Settled): void;
}

type Settled = { report: RunReport } | { killed: true } | { error: unknown };

class QuickJsSession implements ScriptSession {
  private handle: WorkerHandle | undefined;
  private current: RunState | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private nextId = 1;
  /** Workers terminated and not yet exited. */
  private readonly retiring = new Set<Promise<void>>();

  private readonly limits: ScriptLimits;
  private readonly timer: () => number;
  private readonly cpu: CpuSource;
  private readonly prelude: string;
  private readonly stackMb: number;
  private readonly workerUrl: URL;
  private readonly readTimeout: number;

  constructor(
    limits: ScriptLimits,
    clocks: { timer: () => number; cpu: CpuSource },
    prelude: string,
    stackMb: number,
    workerUrl: URL,
    readTimeout: number,
  ) {
    this.readTimeout = readTimeout;
    this.limits = limits;
    this.timer = clocks.timer;
    this.cpu = clocks.cpu;
    this.prelude = prelude;
    this.stackMb = stackMb;
    this.workerUrl = workerUrl;
  }

  /**
   * Starts the session's worker with one QuickJS runtime (REQ-SCR-002, REQ-SCR-003). Any failure,
   * including Node refusing to create the thread, is `SpurError` `INTERNAL` with the cause attached,
   * and leaves no worker or port behind.
   */
  async start(): Promise<void> {
    const failed = (error: unknown) =>
      new SpurError('INTERNAL', 'The script worker failed to start', { cause: error });
    let wasmModule: WebAssembly.Module;
    try {
      wasmModule = await compiledQuickJs();
    } catch (error) {
      throw failed(error);
    }
    const channel = new MessageChannel();
    const signal = new Int32Array(new SharedArrayBuffer(SIGNAL_SLOTS * 4));
    const config: WorkerConfig = {
      wasmModule,
      memoryBytes: this.limits.memoryBytes,
      stackBytes: this.limits.stackBytes,
      prelude: this.prelude,
      seal: SEAL_SOURCE,
      scriptFilename: SCRIPT_FILENAME,
      signal: signal.buffer as SharedArrayBuffer,
      replies: channel.port2,
    };
    let worker: Worker;
    try {
      worker = new Worker(this.workerUrl, {
        workerData: config,
        transferList: [channel.port2],
        resourceLimits: { stackSizeMb: this.stackMb },
        // None of the host's environment or argv in the thread (REQ-SCR-004).
        env: {},
        argv: [],
      });
    } catch (error) {
      // For example ERR_WORKER_INIT_FAILED when the thread's stack cannot be reserved.
      channel.port1.close();
      channel.port2.close();
      throw failed(error);
    }
    workers.started += 1;
    workers.live += 1;
    const exited = new Promise<void>((resolve) => {
      worker.once('exit', () => {
        workers.live -= 1;
        channel.port1.close();
        // Only the session's own worker ends its run; a retired worker exits on its own time.
        if (this.handle?.worker === worker) {
          this.handle = undefined;
          this.settleCurrent({ error: new Error('The script worker exited during a run') });
        }
        resolve();
      });
    });
    const handle: WorkerHandle = { worker, replies: channel.port1, signal, exited };
    try {
      await new Promise<void>((resolve, reject) => {
        worker.once('error', reject);
        worker.once('exit', (code) =>
          reject(new Error(`The script worker exited with code ${code} before it was ready`)),
        );
        worker.once('message', (message: unknown) => {
          if (parseWorkerMessage(message)?.type === 'ready') resolve();
          else reject(new Error('The script worker sent something other than ready first'));
        });
      });
    } catch (error) {
      await worker.terminate();
      await exited;
      throw failed(error);
    }
    worker.removeAllListeners('error');
    worker.on('message', (message: unknown) => this.onMessage(handle, message));
    // An uncaught error in the worker is followed by its exit: the run ends with INTERNAL.
    worker.on('error', (error) => this.settleCurrent({ error }));
    this.idle(handle);
    this.handle = handle;
  }

  run(bundle: ScriptBundle, input: ScriptInput, host: ScriptHost): Promise<ScriptResult> {
    // Runs are serialised: one interrupt state per worker.
    const next = this.queue.then(() => this.runOne(bundle, input, host));
    this.queue = next.catch(() => undefined);
    return next;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.queue;
    if (this.handle !== undefined) this.retire(this.handle);
    // No worker outlives its session: wait for every retired worker to exit.
    await Promise.all(this.retiring);
  }

  /** A worker with no run does not keep the process alive. */
  private idle(handle: WorkerHandle): void {
    handle.worker.unref();
  }

  /** Ends the current run, if any; later outcomes for the same run are ignored. */
  private settleCurrent(result: Settled): void {
    const run = this.current;
    if (run === undefined) return;
    this.current = undefined;
    run.settle(result);
  }

  private onMessage(handle: WorkerHandle, raw: unknown): void {
    const run = this.current;
    // Between a kill and the worker's exit, a message it had already posted may still arrive.
    if (run === undefined) return;
    const message = parseWorkerMessage(raw);
    if (message?.type === 'done' && message.id === run.id) {
      this.settleCurrent({ report: message.report });
    } else if (message?.type === 'call' && message.id === run.id) {
      void this.answer(handle, run, message.fn, message.args);
    } else {
      // A malformed, unexpected or stale message: the worker is not trusted any more.
      this.settleCurrent({ error: new Error('The script worker broke the message protocol') });
    }
  }

  /** Runs one bridge call on the host and wakes the worker with the reply. */
  private async answer(
    handle: WorkerHandle,
    run: RunState,
    fn: BridgeFunction | typeof START_MAPPING,
    args: WireValue[],
  ): Promise<void> {
    const values: BridgeValue[] = args.map((a) =>
      typeof a === 'object' && a !== null ? REJECTED : a,
    );
    const { bridge } = run;
    let reply: HopReply;
    try {
      let value: string | null | undefined;
      switch (fn) {
        case START_MAPPING:
          // REQ-SCR-003: cpuMillis is the mapping's own budget. The bootstrap, bridge, prelude and
          // seal are the host's work, so the clock and the deadline for the mapping start here.
          run.phase = 'mapping';
          run.startedAt = this.timer();
          run.budget = this.limits.cpuMillis;
          run.deadline = wallClockDeadlineMillis(this.limits.cpuMillis);
          run.waitMs = 0;
          break;
        case 'lookup':
          value = bridge.lookup(values);
          break;
        case 'reverse':
          value = bridge.reverse(values);
          break;
        case 'now':
          value = bridge.now();
          break;
        case 'chain':
          bridge.chain();
          break;
        case 'log':
          bridge.log(values);
          break;
        // The async reads; messages.ts admits no other function names.
        case 'counterNext':
          value = await this.wait(run, () => bridge.counterNext(values));
          break;
        case 'stateGet':
          value = await this.wait(run, () => bridge.stateGet(values));
          break;
        case 'stateSet':
          await this.wait(run, () => bridge.stateSet(values));
          break;
        case 'stateDelete':
          await this.wait(run, () => bridge.stateDelete(values));
          break;
      }
      reply = { ok: true, value };
    } catch (error) {
      const e = error instanceof Error ? error : new Error(String(error));
      reply = { ok: false, name: e.name, message: e.message };
    }
    // The run ended (the worker died) while an async host read was in flight: nobody waits.
    if (this.current !== run) return;
    // Bridge breaches and host failures are fatal: the run is interrupted even if the script
    // catches the error (REQ-SCR-003, REQ-SCR-012).
    if (bridge.fatal !== undefined || bridge.hostFailure !== undefined) this.interrupt(handle);
    // The reply is posted before the flag is set: the worker waits for the flag, not for the
    // notify, which may arrive late (see `hop` in worker.ts).
    handle.replies.postMessage(reply);
    Atomics.store(handle.signal, SIGNAL_REPLY, 1);
    Atomics.notify(handle.signal, SIGNAL_REPLY);
  }

  /**
   * An async host read: neither the CPU budget nor the wall-clock deadline is charged. Q-248: a
   * read pending past `hostReadTimeoutMillis` ends the run with `INTERNAL` (the worker, blocked
   * waiting for the reply, is replaced); the read's late result is ignored.
   */
  private async wait<T>(run: RunState, read: () => Promise<T>): Promise<T> {
    const started = this.timer();
    run.waiting = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        const error = new SpurError(
          'INTERNAL',
          `A script host read was pending longer than ${this.readTimeout} ms`,
        );
        if (this.current === run) this.settleCurrent({ error });
        reject(error);
      }, this.readTimeout);
    });
    try {
      return await Promise.race([read(), expired]);
    } finally {
      clearTimeout(timeout);
      run.waiting = false;
      run.waitMs += this.timer() - started;
    }
  }

  private interrupt(handle: WorkerHandle): void {
    Atomics.store(handle.signal, SIGNAL_INTERRUPT, 1);
  }

  /** Wall-clock milliseconds of the current phase, less async host reads (Q-248). */
  private wallUsed(run: RunState): number {
    return this.timer() - run.startedAt - run.waitMs;
  }

  /**
   * CPU milliseconds of the current phase. The mapping's are the worker thread's own CPU time,
   * which the worker publishes between bytecode steps (Q-288); time the thread waits for a core
   * or for a host reply is not in it. The host's setup is measured on the timer.
   */
  private cpuUsed(run: RunState): number {
    if (run.phase === 'setup') return this.wallUsed(run);
    return this.cpu(Atomics.load(run.signal, SIGNAL_CPU_MICROS) / 1000);
  }

  /** The CPU budget (via the interrupt handler) and the wall-clock deadline (a hard kill). */
  private tick(handle: WorkerHandle, run: RunState): void {
    if (run.waiting) return;
    if (!run.timedOut && this.cpuUsed(run) > run.budget) {
      run.timedOut = true;
      this.interrupt(handle);
    }
    if (this.wallUsed(run) > run.deadline) {
      // Q-237: a long native call QuickJS cannot interrupt. Terminate the thread; the session
      // starts a new worker for its next document. Other sessions have their own workers.
      this.settleCurrent({ killed: true });
    }
  }

  private async runOne(
    bundle: ScriptBundle,
    input: ScriptInput,
    host: ScriptHost,
  ): Promise<ScriptResult> {
    if (this.closed) throw new SpurError('INTERNAL', 'The script session is closed');
    check(bundleSchema, bundle, 'script bundle');
    const hook = hookOf(bundle, check(inputSchema, input, 'script input').hook);
    if (hook === 'mapping') {
      // CR-030 "Port": hooks run only from hook bundles; nothing runs.
      return {
        outcome: {
          kind: 'error',
          code: 'MAPPING_ERROR',
          message: 'A mapping bundle cannot run as a hook (input.hook is set)',
        },
        outputs: [],
        emitted: [],
        chained: [],
        logs: [],
        sideEffects: { counters: [], state: [] },
      };
    }
    const limits = hook === undefined ? this.limits : hookLimits(this.limits);
    let nowIso: string;
    try {
      nowIso = host.now();
    } catch (error) {
      throw new SpurError('INTERNAL', 'ScriptHost.now() failed', { cause: error });
    }
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) {
      throw new SpurError('INTERNAL', 'ScriptHost.now() did not return an ISO instant');
    }
    if (this.handle === undefined) await this.start();
    const handle = this.handle as unknown as WorkerHandle;
    const bridge = new RunBridge({
      host,
      limits,
      artifactId: input.artifactId,
      chainDepth: input.chainDepth,
      readOnly: bundle.kind === 'hook',
    });
    const recorder = readRecorder(host);
    const inputJson = JSON.stringify({
      document: input.document,
      context: input.context,
      chainDepth: input.chainDepth,
      limits: {
        maxOutputDocuments: limits.maxOutputDocuments,
        maxChainDepth: limits.maxChainDepth,
      },
      kind: bundle.kind,
      ...(hook === undefined ? {} : { hook }),
      ...(recorder === undefined ? {} : { trackReads: true }),
    });
    const message: HostMessage = {
      type: 'run',
      id: this.nextId++,
      bootstrap: bootstrapSource(nowMs, randomState(input.randomSeed)),
      compiledJs: bundle.compiledJs,
      inputJson,
    };
    let settle: (result: Settled) => void = () => {};
    const settled = new Promise<Settled>((resolve) => {
      settle = resolve;
    });
    const run: RunState = {
      id: message.id,
      phase: 'setup',
      signal: handle.signal,
      startedAt: this.timer(),
      budget: SETUP_CPU_MILLIS,
      deadline: SETUP_CPU_MILLIS + WALL_CLOCK_ALLOWANCE_MILLIS,
      waitMs: 0,
      waiting: false,
      bridge,
      timedOut: false,
      settle: (result) => settle(result),
    };
    Atomics.store(handle.signal, SIGNAL_INTERRUPT, 0);
    Atomics.store(handle.signal, SIGNAL_CPU_MICROS, 0);
    this.current = run;
    handle.worker.ref();
    // Cleared as soon as the run settles, so a tick always belongs to the current run.
    const ticker = setInterval(() => this.tick(handle, run), TICK_MILLIS);
    handle.worker.postMessage(message);
    const result = await settled;
    clearInterval(ticker);
    // The budget is checked again after the run: QuickJS polls the interrupt handler only between
    // bytecode steps, so an over-budget run is a timeout whatever it returned (Q-237). Only the
    // thread CPU past cpuMillis (Q-288) or the wall-clock backstop (Q-292) makes it one, so a run
    // that hit the memory cap first, on a starved thread, stays MAPPING_MEMORY.
    if (
      run.phase === 'mapping' &&
      (this.cpuUsed(run) > run.budget || this.wallUsed(run) > run.deadline)
    ) {
      run.timedOut = true;
    }

    let report: RunReport = {};
    if ('report' in result) {
      report = result.report;
      // SPEC-Q-247: the worker restores its memory before every run, but an allocation that failed
      // at the cap may have left QuickJS's host-side state inconsistent: that worker is replaced.
      if (report.hostStackOverflow || report.memoryCapped) this.retire(handle);
      else this.idle(handle);
    } else {
      this.retire(handle);
      if ('error' in result) {
        if (result.error instanceof SpurError) throw result.error;
        throw new SpurError('INTERNAL', 'The script sandbox failed', { cause: result.error });
      }
      if (run.phase === 'setup') {
        throw new SpurError(
          'INTERNAL',
          'The sandbox bootstrap or SDK prelude ran past its deadline',
        );
      }
      run.timedOut = true;
    }
    if (bridge.hostFailure !== undefined) {
      throw new SpurError('INTERNAL', 'A script host service failed during the run', {
        cause: bridge.hostFailure.error,
      });
    }
    const { setupThrown, thrown, json } = report;
    // The host's own scripts and the prelude are trusted: only a memory or stack limit may stop
    // them (a setup past SETUP_CPU_MILLIS is a broken prelude, not the mapping's timeout).
    if (
      setupThrown !== undefined &&
      memoryBreach(setupThrown) === undefined &&
      report.memoryCapped !== true
    ) {
      throw new SpurError('INTERNAL', 'The sandbox bootstrap or SDK prelude failed to load');
    }
    let checked: CheckedResult | undefined;
    let invalid: ErrorOutcome | undefined;
    if (json !== undefined) {
      const parsed =
        hook === undefined
          ? checkPreludeResult(json, limits, input.chainDepth, bridge.acceptedChains)
          : checkHookResult(json, limits, input.chainDepth, bridge.acceptedChains);
      if ('outcome' in parsed) checked = parsed;
      else invalid = parsed;
    }
    // WP-205 part 2: the reads reach the test bench whatever the outcome; never the result.
    if (recorder !== undefined && checked !== undefined) recorder(parseTrackedReads(checked.reads));

    let outcome: ScriptResult['outcome'];
    if (report.hostStackOverflow || report.stackBreach) {
      // Q-235: a stack breach in a bridge call, or (fallback) V8's stack ran out before QuickJS's
      // check, in which case the worker was replaced.
      outcome = memoryOutcome('stack', this.limits.stackBytes);
    } else if (bridge.fatal !== undefined) {
      // The breach's own error, when the script let it through, says where the script made it.
      const location =
        thrown !== undefined && thrown.message?.includes(bridge.fatal.message) === true
          ? thrownLocation(thrown, bundle.sourceMap)
          : undefined;
      outcome =
        location === undefined
          ? { kind: 'error', ...bridge.fatal }
          : { kind: 'error', ...bridge.fatal, location };
    } else if (run.timedOut) {
      outcome = {
        kind: 'error',
        code: 'MAPPING_TIMEOUT',
        message: `The mapping ran longer than ${this.limits.cpuMillis} ms of CPU (limit cpuMillis)`,
      };
    } else if (
      report.memoryCapped &&
      (report.instanceFault || setupThrown !== undefined || thrown !== undefined)
    ) {
      // SPEC-Q-247: an error after an allocation found no memory under the cap is the memory
      // breach, whatever QuickJS managed to throw (it may throw null when even the error object
      // cannot be allocated).
      outcome = memoryOutcome('memory', this.limits.memoryBytes);
    } else if (setupThrown !== undefined || thrown !== undefined) {
      outcome = thrownOutcome(setupThrown ?? thrown ?? {}, bundle.sourceMap, this.limits);
    } else if (invalid !== undefined) {
      outcome = invalid;
    } else if (checked !== undefined) {
      outcome = checked.outcome;
    } else {
      this.retire(handle);
      throw new SpurError('INTERNAL', 'The script worker reported no result');
    }
    let hookValue: ScriptResult['hookValue'];
    if (checked !== undefined && outcome.kind === 'ok' && hook !== undefined) {
      const value = checkHookValue(hook.kind, checked.hook, bundle);
      if ('value' in value) hookValue = value.value;
      else outcome = value;
    } else if (hook !== undefined && outcome.kind === 'error' && outcome.code === 'MAPPING_LIMIT') {
      // SPEC-Q-390: a hook keeps only MAPPING_TIMEOUT, MAPPING_MEMORY, fail and FIELD_MISSING; any
      // other cause, a limit the SDK or a forged result reports included, is MAPPING_ERROR.
      outcome = { ...outcome, code: 'MAPPING_ERROR' };
    } else if (hook !== undefined && outcome.kind === 'skip') {
      // HookContext has no skip: only a forged result says so.
      outcome = { kind: 'error', code: 'MAPPING_ERROR', message: 'A hook cannot skip' };
    } else if (hook === undefined && checked?.hook !== undefined && outcome.kind === 'ok') {
      outcome = {
        kind: 'error',
        code: 'MAPPING_ERROR',
        message: 'The SDK prelude returned a hook value for a mapping',
      };
    }
    const done = this.result(outcome, checked, bridge);
    if (hookValue !== undefined && done.outcome.kind === 'ok') done.hookValue = hookValue;
    return done;
  }

  /**
   * Terminates a worker whose instance can no longer be trusted; the next run starts a new one.
   * The run's result does not wait for the thread to exit (a busy WASM call can take a while to
   * stop, more so on a loaded machine): the worker is detached at once, so nothing it still sends
   * reaches the session, and `close` waits for it.
   */
  private retire(handle: WorkerHandle): void {
    if (this.handle === handle) this.handle = undefined;
    const { worker } = handle;
    worker.removeAllListeners('message');
    worker.removeAllListeners('error');
    // A late uncaught error in the retired thread must not become an unhandled 'error' event.
    worker.on('error', () => {});
    const exited = worker.terminate().then(() => handle.exited);
    this.retiring.add(exited);
    void exited.finally(() => this.retiring.delete(exited));
  }

  private result(
    outcome: ScriptResult['outcome'],
    checked: CheckedResult | undefined,
    bridge: RunBridge,
  ): ScriptResult {
    const logs = bridge.finishLogs();
    const kept = outcome.kind === 'ok' || outcome.kind === 'skip';
    const docs = kept ? checked : undefined;
    // REQ-SCR-006: a document that did not succeed commits nothing.
    const result: ScriptResult = {
      outcome,
      outputs: docs?.outputs ?? [],
      emitted: docs?.emitted ?? [],
      chained: docs?.chained ?? [],
      logs,
      sideEffects: kept
        ? { counters: bridge.counters, state: bridge.state }
        : { counters: [], state: [] },
    };
    if (docs?.businessRef !== undefined) result.businessRef = docs.businessRef;
    return result;
  }
}
