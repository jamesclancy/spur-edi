import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads';
import {
  newQuickJSAsyncWASMModule,
  newVariant,
  type QuickJSAsyncContext,
  type QuickJSHandle,
  RELEASE_ASYNC,
} from 'quickjs-emscripten';
import {
  BRIDGE_FUNCTIONS,
  BRIDGE_STACK_RESERVE_DIVISOR,
  type BridgeFunction,
  CPU_PUBLISH_INTERVAL_MILLIS,
  type HopReply,
  type HostMessage,
  MAX_BRIDGE_ARGS,
  type RunReport,
  SIGNAL_CPU_MICROS,
  SIGNAL_INTERRUPT,
  SIGNAL_REPLY,
  START_MAPPING,
  WASM_INITIAL_PAGES,
  type WireValue,
  type WorkerConfig,
  type WorkerMessage,
  wasmMaximumPages,
} from './protocol.ts';
import type { ThrownError } from './result.ts';

// The worker thread that holds one session's QuickJS instance (REQ-SCR-002, REQ-SCR-003, Q-237).
// It only evaluates and reports: every limit, every check on bridge arguments and every outcome is
// decided on the host, which can terminate this thread at any time.

const BOOTSTRAP_FILE = 'spur-bootstrap.js';
const PRELUDE_FILE = 'spur-prelude.js';

const config = workerData as WorkerConfig;
const port = parentPort;
if (port === null) throw new Error('The script worker must run in a worker thread');
const signal = new Int32Array(config.signal);

/**
 * SPEC-Q-247: the instance's memory, capped at its initial size plus `memoryBytes` (REQ-SCR-003).
 * The emscripten runtime grows it with `memory.grow`, trying smaller steps after a failure; a
 * failure that no later growth follows means an allocation found no memory.
 */
let memoryCapHit = false;
// @types/node declares the WebAssembly types but not the global value.
const { Memory } = (
  globalThis as unknown as {
    WebAssembly: {
      Memory: new (descriptor: {
        initial: number;
        maximum: number;
      }) => NonNullable<VariantOptions['wasmMemory']>;
    };
  }
).WebAssembly;
const memory = new Memory({
  initial: WASM_INITIAL_PAGES,
  maximum: wasmMaximumPages(config.memoryBytes),
});
const grow = memory.grow.bind(memory);
memory.grow = (delta: number): number => {
  try {
    const pages = grow(delta);
    memoryCapHit = false;
    return pages;
  } catch (error) {
    memoryCapHit = true;
    throw error;
  }
};

type VariantOptions = NonNullable<Parameters<typeof newVariant>[1]>;

const module = await newQuickJSAsyncWASMModule(
  newVariant(RELEASE_ASYNC, { wasmModule: config.wasmModule, wasmMemory: memory }),
);
const runtime = module.newRuntime();
runtime.setMemoryLimit(config.memoryBytes);
runtime.setMaxStackSize(config.stackBytes);

/**
 * Q-235: a bridge call needs this much of the script's stack left. A call made closer to
 * `stackBytes` is a stack breach that ends the run (`MAPPING_MEMORY`) even if the script catches
 * it, so recursion through host calls cannot swallow QuickJS's stack overflow and carry on.
 */
const bridgeStackReserve = Math.floor(config.stackBytes / BRIDGE_STACK_RESERVE_DIVISOR);

/** A bridge call found the script's stack exhausted: stop at once (fatal, like other breaches). */
let stackBreach = false;
/** V8's own stack ran out during this run: stop at once, the host replaces this worker. */
let hostStackOverflow = false;
/**
 * The bridge itself failed (no reply to a hop). That is never the script's error: it must not
 * become a catchable exception, so the run stops and the worker dies with it (INTERNAL).
 */
let bridgeFault: Error | undefined;

/**
 * Q-288: the thread's CPU usage when the mapping phase started, or undefined outside it. The
 * REQ-SCR-003 `cpuMillis` budget is this thread's own CPU time, so time spent waiting for a core
 * on a loaded machine, or blocked in `Atomics.wait` for a host reply (Q-248), is not charged.
 */
let cpuStart: NodeJS.CpuUsage | undefined;
/** `performance.now()` of the last write to the CPU slot: writes are at most one per interval. */
let cpuPublishedAt = 0;

/** Writes the thread CPU microseconds since the mapping started to the signal slot. */
function publishCpu(): void {
  if (cpuStart === undefined) return;
  const used = process.threadCpuUsage(cpuStart);
  Atomics.store(signal, SIGNAL_CPU_MICROS, Math.min(used.user + used.system, 0x7fff_ffff));
}

/** The mapping phase starts: its CPU is measured from here (Q-288). */
function startCpu(): void {
  Atomics.store(signal, SIGNAL_CPU_MICROS, 0);
  cpuStart = process.threadCpuUsage();
  cpuPublishedAt = performance.now();
}

/** The mapping phase ends: the final value is written, for the host's post-run check. */
function stopCpu(): void {
  publishCpu();
  cpuStart = undefined;
}

runtime.setInterruptHandler(() => {
  if (cpuStart !== undefined) {
    const now = performance.now();
    if (now - cpuPublishedAt >= CPU_PUBLISH_INTERVAL_MILLIS) {
      cpuPublishedAt = now;
      publishCpu();
    }
  }
  return (
    stackBreach ||
    hostStackOverflow ||
    bridgeFault !== undefined ||
    Atomics.load(signal, SIGNAL_INTERRUPT) !== 0
  );
});

const post = (message: WorkerMessage) => port.postMessage(message);

/** The id of the document being run; every hop carries it. */
let runId = 0;

/**
 * A blocking hop: the host posts the reply on the replies port, stores 1 in `SIGNAL_REPLY`, then
 * notifies. A wake is only a hint, never proof of a reply: when the host thread is descheduled
 * between its store and its notify, this thread sees the 1 without sleeping, takes the reply and
 * may already wait for its next hop when the late notify arrives. So it waits until the flag is
 * set, which the host does only after the reply is posted.
 */
function hop(fn: BridgeFunction | typeof START_MAPPING, args: WireValue[]): HopReply {
  Atomics.store(signal, SIGNAL_REPLY, 0);
  post({ type: 'call', id: runId, fn, args });
  while (Atomics.load(signal, SIGNAL_REPLY) === 0) Atomics.wait(signal, SIGNAL_REPLY, 0);
  const received = receiveMessageOnPort(config.replies);
  if (received === undefined) {
    bridgeFault ??= new Error('The script host sent no reply to a bridge call');
    throw bridgeFault;
  }
  return received.message as HopReply;
}

function isHostStackOverflow(error: unknown): boolean {
  return error instanceof RangeError && /call stack/i.test(error.message);
}

function toWire(ctx: QuickJSAsyncContext, handle: QuickJSHandle): WireValue {
  switch (ctx.typeof(handle)) {
    case 'string':
      return ctx.getString(handle);
    case 'number': {
      // The host schema takes finite numbers only; NaN and Infinity are refused like objects.
      const n = ctx.getNumber(handle);
      return Number.isFinite(n) ? n : { rejected: true };
    }
    case 'boolean':
      return ctx.sameValue(handle, ctx.true);
    case 'undefined':
      return undefined;
    default:
      // Objects, functions and symbols never cross: arguments are copied primitives (REQ-SCR-004).
      return ctx.sameValue(handle, ctx.null) ? null : { rejected: true };
  }
}

/**
 * True when less than `bridgeStackReserve` of the script's stack is left: QuickJS's own check,
 * run with the limit lowered by the reserve, on an empty function (Q-235).
 */
function stackExhausted(ctx: QuickJSAsyncContext, probe: QuickJSHandle): boolean {
  runtime.setMaxStackSize(config.stackBytes - bridgeStackReserve);
  try {
    const result = ctx.callFunction(probe, ctx.undefined);
    if (result.error === undefined) {
      result.value.dispose();
      return false;
    }
    // Only QuickJS's stack check counts; an interrupt (the CPU budget) is not a stack breach.
    // The error is read without running script code (no `dump`, which needs stack of its own).
    try {
      return readString(ctx, result.error, 'message') !== 'interrupted';
    } finally {
      result.error.dispose();
    }
  } finally {
    runtime.setMaxStackSize(config.stackBytes);
  }
}

/**
 * Defines `__spurHost`, one function per bridge capability, each a hop to the host. Returns the
 * stack probe, which the caller disposes before the context.
 */
function installBridge(ctx: QuickJSAsyncContext): QuickJSHandle {
  const host = ctx.newObject();
  const probe = ctx.unwrapResult(ctx.evalCode('(function () {})', BOOTSTRAP_FILE));
  for (const fn of BRIDGE_FUNCTIONS) {
    const f = ctx.newFunction(fn, (...args) => {
      try {
        if (stackBreach || stackExhausted(ctx, probe)) {
          stackBreach = true;
          const error = new Error('stack overflow');
          error.name = 'InternalError';
          throw error;
        }
        // Script values must never look like a protocol break (INTERNAL): everything the host
        // schema (messages.ts) refuses is caught here as the script's own TypeError.
        if (args.length > MAX_BRIDGE_ARGS) {
          throw new TypeError(`Too many arguments to __spurHost.${fn}`);
        }
        const reply = hop(
          fn,
          args.map((h) => toWire(ctx, h)),
        );
        if (!reply.ok) {
          const error = new Error(reply.message);
          error.name = reply.name;
          throw error;
        }
        const { value } = reply;
        if (value === undefined) return ctx.undefined;
        return value === null ? ctx.null : ctx.newString(value);
      } catch (error) {
        // A host stack overflow must not become a catchable script error (fallback, Q-235).
        if (isHostStackOverflow(error)) hostStackOverflow = true;
        throw error;
      }
    });
    ctx.setProp(host, fn, f);
    f.dispose();
  }
  ctx.setProp(ctx.global, '__spurHost', host);
  host.dispose();
  return probe;
}

/** Evaluates a script; returns what it threw, or undefined. */
function evaluate(
  ctx: QuickJSAsyncContext,
  code: string,
  filename: string,
): ThrownError | undefined {
  const result = ctx.evalCode(code, filename);
  if (result.error === undefined) {
    result.value.dispose();
    return undefined;
  }
  return readError(ctx, result.error);
}

/**
 * What a thrown value says about itself, read inside the sandbox by the bootstrap's
 * `__spurDescribe`, so its getters and traps run under the script's limits, never in the host.
 */
function readError(ctx: QuickJSAsyncContext, handle: QuickJSHandle): ThrownError {
  if (describeFn === undefined) {
    // The bootstrap itself failed: there is nothing to describe the error with.
    handle.dispose();
    return {};
  }
  let result: ReturnType<QuickJSAsyncContext['callFunction']>;
  try {
    result = ctx.callFunction(describeFn, ctx.undefined, handle);
  } finally {
    handle.dispose();
  }
  if (result.error !== undefined) {
    // Interrupted or out of memory again: the outcome comes from the run state.
    result.error.dispose();
    return {};
  }
  try {
    return ctx.typeof(result.value) === 'string' ? parseThrown(ctx.getString(result.value)) : {};
  } finally {
    result.value.dispose();
  }
}

function parseThrown(payload: string): ThrownError {
  try {
    const value = JSON.parse(payload) as unknown;
    if (value !== null && typeof value === 'object') {
      const pick = (key: string) => {
        const v = (value as Record<string, unknown>)[key];
        return typeof v === 'string' ? v : undefined;
      };
      return {
        name: pick('name'),
        message: pick('message'),
        stack: pick('stack'),
        code: pick('code'),
      };
    }
  } catch {
    // Fall through: an unreadable report is still an error.
  }
  return {};
}

function readString(
  ctx: QuickJSAsyncContext,
  handle: QuickJSHandle,
  key: string,
): string | undefined {
  const value = ctx.getProp(handle, key);
  try {
    return ctx.typeof(value) === 'string' ? ctx.getString(value) : undefined;
  } finally {
    value.dispose();
  }
}

/**
 * Calls the sealed entry with the input as JSON, once (REQ-SCR-005). The entry is the handle taken
 * before the bundle ran: the `configurable: false` seal does not hold in QuickJS, so the global
 * `__spurInvoke` may be the script's own by now. The host still re-checks everything it returns.
 */
function invoke(ctx: QuickJSAsyncContext, entry: QuickJSHandle, inputJson: string): RunReport {
  const text = ctx.newString(inputJson);
  let result: ReturnType<QuickJSAsyncContext['callFunction']>;
  try {
    result = ctx.callFunction(entry, ctx.undefined, text);
  } finally {
    text.dispose();
  }
  if (result.error !== undefined) return { thrown: readError(ctx, result.error) };
  const reply = result.value;
  try {
    const kind = readString(ctx, reply, 'kind');
    const payload = readString(ctx, reply, 'payload') ?? '';
    return kind === 'result' ? { json: payload } : { thrown: parseThrown(payload) };
  } finally {
    reply.dispose();
  }
}

/**
 * The bootstrap's `__spurDescribe` for the current context, taken before any script code runs, so
 * a replaced global cannot change how thrown values are described.
 */
let describeFn: QuickJSHandle | undefined;

/** One document: a fresh context (REQ-SCR-002), disposed whatever the outcome. */
function runOne(message: HostMessage): RunReport {
  restoreMemory();
  hostStackOverflow = false;
  stackBreach = false;
  memoryCapHit = false;
  describeFn = undefined;
  const ctx = runtime.newContext();
  let probe: QuickJSHandle | undefined;
  let entry: QuickJSHandle | undefined;
  let report: RunReport;
  try {
    let setupThrown = evaluate(ctx, message.bootstrap, BOOTSTRAP_FILE);
    if (setupThrown === undefined) {
      describeFn = ctx.getProp(ctx.global, '__spurDescribe');
      probe = installBridge(ctx);
      setupThrown =
        evaluate(ctx, config.prelude, PRELUDE_FILE) ?? evaluate(ctx, config.seal, PRELUDE_FILE);
    }
    if (setupThrown !== undefined) {
      report = { setupThrown };
    } else {
      // Taken before any script code runs (see `invoke`).
      entry = ctx.getProp(ctx.global, '__spurInvoke');
      // The host's setup is done: the mapping's cpuMillis and wall-clock deadline start now.
      startCpu();
      try {
        hop(START_MAPPING, []);
        const thrown = evaluate(ctx, message.compiledJs, config.scriptFilename);
        report = thrown === undefined ? invoke(ctx, entry, message.inputJson) : { thrown };
      } finally {
        stopCpu();
      }
    }
  } catch (error) {
    // SPEC-Q-247: QuickJS can trap on an allocation that failed at the memory cap. That is the
    // script's memory breach, but the instance is not trusted any more: the host replaces it.
    if (memoryCapHit) return { memoryCapped: true, instanceFault: true };
    // Anything else is a fault of the sandbox itself: the worker dies and the host reports it.
    if (!isHostStackOverflow(error)) throw error;
    hostStackOverflow = true;
    report = {};
  }
  if (hostStackOverflow) {
    // The instance may be inconsistent: leave the context, the host terminates this worker.
    return { hostStackOverflow: true };
  }
  entry?.dispose();
  describeFn?.dispose();
  describeFn = undefined;
  probe?.dispose();
  ctx.dispose();
  if (stackBreach) return { stackBreach: true };
  return memoryCapHit ? { ...report, memoryCapped: true } : report;
}

/**
 * SPEC-Q-247 (REQ-SCR-009): the instance's memory once the runtime is fully set up (limits and
 * interrupt handler included) and idle. Every run starts from these bytes, so what an earlier run
 * left behind (grown pages, a fragmented heap) never changes whether a later run fits under the
 * cap. Between runs no context, handle or asyncify frame is live, so the QuickJS runtime and
 * allocator state are all in this memory. Restoring costs about 1 ms per run.
 */
const snapshot = new Uint8Array(memory.buffer.slice(0));

/** Puts the memory back to `snapshot`; pages grown since are zeroed, as fresh pages would be. */
function restoreMemory(): void {
  const bytes = new Uint8Array(memory.buffer);
  bytes.set(snapshot);
  if (bytes.length > snapshot.length) bytes.fill(0, snapshot.length);
}

port.on('message', (message: HostMessage) => {
  runId = message.id;
  const report = runOne(message);
  // Uncaught here: the host sees the worker's error and exit, and the run ends with INTERNAL.
  if (bridgeFault !== undefined) throw bridgeFault;
  post({ type: 'done', id: message.id, report });
});
post({ type: 'ready' });
