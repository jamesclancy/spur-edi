import { editypeSchema, SpurError } from '@spur/domain';
import { SANDBOX_PRELUDE } from '@spur/mapping-sdk/sandbox-prelude';
import type {
  ScriptBundle,
  ScriptHost,
  ScriptInput,
  ScriptLimits,
  ScriptResult,
  ScriptRuntime,
  ScriptSession,
} from '@spur/ports';
import type {
  QuickJSAsyncContext,
  QuickJSAsyncRuntime,
  QuickJSAsyncWASMModule,
  QuickJSHandle,
} from 'quickjs-emscripten';
import { z } from 'zod';
import { SCRIPT_FILENAME } from '../abi.ts';
import { bootstrapSource, randomState, SEAL_SOURCE } from './bootstrap.ts';
import { type BridgeValue, REJECTED, RunBridge } from './bridge.ts';
import {
  type CheckedResult,
  checkPreludeResult,
  type ErrorOutcome,
  memoryBreach,
  memoryOutcome,
  type ThrownError,
  thrownOutcome,
} from './result.ts';
import { instantiateQuickJs } from './wasm.ts';

/**
 * CPU milliseconds the host's own setup (bootstrap, bridge, prelude, seal) may use before the
 * mapping's `cpuMillis` starts. It only guards against a broken prelude; setup takes about 11 ms.
 */
const SETUP_CPU_MILLIS = 10_000;

/** File names the host gives its own scripts; only `mapping.js` frames are source-mapped. */
const BOOTSTRAP_FILE = 'spur-bootstrap.js';
const PRELUDE_FILE = 'spur-prelude.js';
const INVOKE_FILE = 'spur-invoke.js';
const DESCRIBE_FILE = 'spur-describe.js';

export interface QuickJsRuntimeOptions {
  /**
   * Monotonic milliseconds for the CPU budget (REQ-SCR-003). Defaults to `performance.now()`;
   * engine code keeps `Date.now()` out (REQ-CON-006).
   */
  timer?: () => number;
  /**
   * The in-sandbox SDK runtime (the prelude slot, see README). Defaults to `SANDBOX_PRELUDE`, the
   * real `@spur/mapping-sdk` runtime (WP-203).
   */
  prelude?: string;
}

const positiveInt = z.number().int().positive();
/** REQ-SCR-003 limits, validated at `open` (REQ-CON-003). */
export const scriptLimitsSchema = z.strictObject({
  memoryBytes: positiveInt,
  cpuMillis: positiveInt,
  stackBytes: positiveInt,
  maxOutputDocuments: z.number().int().nonnegative(),
  maxChainDepth: z.number().int().nonnegative(),
  maxStateWrites: z.number().int().nonnegative(),
});

const bundleSchema = z.object({
  kind: z.enum(['mapping', 'hook']),
  compiledJs: z.string(),
  sourceMap: z.string(),
});
const inputSchema = z.object({
  artifactId: z.string().min(1),
  document: z.object({ editype: editypeSchema, messageType: z.string().min(1) }),
  context: z.object({ route: z.object({ code: z.string() }) }),
  chainDepth: z.number().int().nonnegative(),
  randomSeed: z.string(),
});

function check<T>(schema: z.ZodType<T>, value: unknown, what: string): void {
  const parsed = schema.safeParse(value);
  if (parsed.success) return;
  const at = parsed.error.issues.map((i) => i.path.map(String).join('.') || '(root)').join(', ');
  throw new SpurError('CONFIG_INVALID', `Invalid ${what} at ${at}`);
}

/** `ScriptRuntime` on quickjs-emscripten, asyncify release variant (REQ-SCR-002, ADR-004). */
export function createQuickJsRuntime(options: QuickJsRuntimeOptions = {}): ScriptRuntime {
  const timer = options.timer ?? (() => performance.now());
  const prelude = options.prelude ?? SANDBOX_PRELUDE;
  return {
    async open(limits: ScriptLimits): Promise<ScriptSession> {
      check(scriptLimitsSchema, limits, 'script limits');
      const session = new QuickJsSession({ ...limits }, timer, prelude);
      await session.start();
      return session;
    },
  };
}

/** Per-run state the runtime's interrupt handler reads. */
interface RunState {
  /** When the current phase started: the host's setup, then the mapping. */
  startedAt: number;
  /** CPU milliseconds the current phase may use: `SETUP_CPU_MILLIS`, then `cpuMillis`. */
  budget: number;
  bridge: RunBridge;
  timedOut: boolean;
}

/** A failure outside QuickJS's own error handling: the WASM instance is no longer usable. */
class HostFault {
  readonly error: unknown;
  constructor(error: unknown) {
    this.error = error;
  }
}

class QuickJsSession implements ScriptSession {
  private module: QuickJSAsyncWASMModule | undefined;
  private runtime: QuickJSAsyncRuntime | undefined;
  private current: RunState | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  private readonly limits: ScriptLimits;
  private readonly timer: () => number;
  private readonly prelude: string;

  constructor(limits: ScriptLimits, timer: () => number, prelude: string) {
    this.limits = limits;
    this.timer = timer;
    this.prelude = prelude;
  }

  /** One QuickJS runtime per session, with the memory and stack limits (REQ-SCR-002, 003). */
  async start(): Promise<void> {
    this.module = await instantiateQuickJs();
    const runtime = this.module.newRuntime();
    runtime.setMemoryLimit(this.limits.memoryBytes);
    runtime.setMaxStackSize(this.limits.stackBytes);
    runtime.setInterruptHandler(() => this.shouldInterrupt());
    this.runtime = runtime;
  }

  run(bundle: ScriptBundle, input: ScriptInput, host: ScriptHost): Promise<ScriptResult> {
    // Runs are serialised: one interrupt state and one asyncify stack per runtime.
    const next = this.queue.then(() => this.runOne(bundle, input, host));
    this.queue = next.catch(() => undefined);
    return next;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.queue;
    try {
      this.runtime?.dispose();
    } catch {
      // quickjs-emscripten 0.32 unregisters an async runtime before freeing it, so host functions
      // still waiting for the final garbage collection throw here. The instance is dropped below
      // either way and its memory goes with it.
    }
    this.runtime = undefined;
    this.module = undefined;
  }

  private shouldInterrupt(): boolean {
    const run = this.current;
    if (run === undefined) return false;
    const { bridge } = run;
    if (bridge.fatal || bridge.hostFailure || bridge.hostStackOverflow || run.timedOut) return true;
    if (this.cpuUsed(run) > run.budget) run.timedOut = true;
    return run.timedOut;
  }

  private cpuUsed(run: RunState): number {
    return this.timer() - run.startedAt - run.bridge.hostWaitMs;
  }

  private async runOne(
    bundle: ScriptBundle,
    input: ScriptInput,
    host: ScriptHost,
  ): Promise<ScriptResult> {
    if (this.closed) throw new SpurError('INTERNAL', 'The script session is closed');
    check(bundleSchema, bundle, 'script bundle');
    check(inputSchema, input, 'script input');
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
    if (this.runtime === undefined) await this.start();
    const runtime = this.runtime as QuickJSAsyncRuntime;
    const bridge = new RunBridge({
      host,
      limits: this.limits,
      artifactId: input.artifactId,
      chainDepth: input.chainDepth,
      readOnly: bundle.kind === 'hook',
      timer: this.timer,
    });
    const run: RunState = {
      startedAt: this.timer(),
      budget: SETUP_CPU_MILLIS,
      bridge,
      timedOut: false,
    };
    this.current = run;
    // REQ-SCR-002: a fresh context per document, disposed whatever the outcome.
    const ctx = runtime.newContext();
    let checked: CheckedResult | undefined;
    let invalid: ErrorOutcome | undefined;
    let thrown: ThrownError | undefined;
    let fault: unknown;
    try {
      thrown = await this.evaluate(
        ctx,
        bootstrapSource(nowMs, randomState(input.randomSeed)),
        BOOTSTRAP_FILE,
      );
      if (thrown === undefined) {
        installBridge(ctx, bridge);
        thrown =
          (await this.evaluate(ctx, this.prelude, PRELUDE_FILE)) ??
          (await this.evaluate(ctx, SEAL_SOURCE, PRELUDE_FILE));
      }
      // The host's own scripts and the prelude are trusted: only a limit may stop them.
      if (thrown !== undefined && memoryBreach(thrown) === undefined && !bridge.hostStackOverflow) {
        throw new SpurError('INTERNAL', 'The sandbox bootstrap or SDK prelude failed to load');
      }
      // REQ-SCR-003: cpuMillis is the mapping's own budget. The bootstrap, bridge, prelude and seal
      // are the host's work, so the clock for the mapping starts here.
      run.startedAt = this.timer();
      run.budget = this.limits.cpuMillis;
      thrown ??= await this.evaluate(ctx, bundle.compiledJs, SCRIPT_FILENAME);
      if (thrown === undefined) {
        const reply = await this.invoke(ctx, input, bundle.kind);
        if (reply.kind === 'thrown') thrown = reply.thrown;
        else {
          const result = checkPreludeResult(reply.json, this.limits, input.chainDepth);
          if ('outcome' in result) checked = result;
          else invalid = result;
        }
      }
    } catch (error) {
      if (!(error instanceof HostFault)) {
        ctx.dispose();
        throw error;
      }
      fault = error.error;
    } finally {
      // SPEC-Q-237: QuickJS polls the interrupt handler only between bytecode steps, so one long
      // native call (JSON.parse, Array.join) can run past cpuMillis unseen. The budget is
      // checked again here: an over-budget run is a timeout whatever it returned.
      if (this.cpuUsed(run) > run.budget) run.timedOut = true;
      this.current = undefined;
    }
    // SPEC-Q-235: the host's own stack overflowed, in the WASM, in a bridge call or while reading
    // the error. The instance may be inconsistent: drop it, the next document gets a new one.
    const stackBreach =
      (fault !== undefined && isHostStackOverflow(fault)) ||
      bridge.hostStackOverflow ||
      (thrown !== undefined && isHostStackOverflow(thrown));
    if (fault !== undefined || stackBreach) {
      this.runtime = undefined;
      this.module = undefined;
    } else {
      ctx.dispose();
    }
    if (bridge.hostFailure !== undefined) {
      throw new SpurError('INTERNAL', 'A script host service failed during the run', {
        cause: bridge.hostFailure.error,
      });
    }
    if (fault !== undefined && !stackBreach) {
      throw new SpurError('INTERNAL', 'The script sandbox failed', { cause: fault });
    }

    let outcome: ScriptResult['outcome'];
    if (stackBreach) {
      outcome = memoryOutcome('stack', this.limits.stackBytes);
    } else if (bridge.fatal !== undefined) {
      outcome = { kind: 'error', ...bridge.fatal };
    } else if (run.timedOut) {
      outcome = {
        kind: 'error',
        code: 'MAPPING_TIMEOUT',
        message: `The mapping ran longer than ${this.limits.cpuMillis} ms of CPU (limit cpuMillis)`,
      };
    } else if (thrown !== undefined) {
      outcome = thrownOutcome(thrown, bundle.sourceMap, this.limits);
    } else if (invalid !== undefined) {
      outcome = invalid;
    } else {
      outcome = (checked as CheckedResult).outcome;
    }
    return this.result(outcome, checked, bridge);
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

  /** Evaluates a script; returns what it threw, or undefined. */
  private async evaluate(
    ctx: QuickJSAsyncContext,
    code: string,
    filename: string,
  ): Promise<ThrownError | undefined> {
    const result = await guard(() => ctx.evalCodeAsync(code, filename));
    if (result.error === undefined) {
      result.value.dispose();
      return undefined;
    }
    return this.readError(ctx, result.error);
  }

  /**
   * What a thrown value says about itself. Reading `name` or `message` may run script code
   * (getters, Proxy traps), so it is read inside the sandbox by the bootstrap's `__spurDescribe`,
   * under the same limits as the script. A host fault while doing so drops the instance.
   */
  private async readError(ctx: QuickJSAsyncContext, handle: QuickJSHandle): Promise<ThrownError> {
    try {
      // `__spurError` is a non-configurable data property, so this write runs no script code.
      ctx.setProp(ctx.global, '__spurError', handle);
    } finally {
      handle.dispose();
    }
    const result = await guard(() =>
      ctx.evalCodeAsync('__spurDescribe(__spurError)', DESCRIBE_FILE),
    );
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

  /** Calls the sealed entry with the input as JSON, once (REQ-SCR-005). */
  private async invoke(
    ctx: QuickJSAsyncContext,
    input: ScriptInput,
    kind: ScriptBundle['kind'],
  ): Promise<{ kind: 'result'; json: string } | { kind: 'thrown'; thrown: ThrownError }> {
    const json = JSON.stringify({
      document: input.document,
      context: input.context,
      chainDepth: input.chainDepth,
      limits: {
        maxOutputDocuments: this.limits.maxOutputDocuments,
        maxChainDepth: this.limits.maxChainDepth,
      },
      kind,
    });
    const text = ctx.newString(json);
    ctx.setProp(ctx.global, '__spurInput', text);
    text.dispose();
    const result = await guard(() => ctx.evalCodeAsync('__spurInvoke(__spurInput)', INVOKE_FILE));
    if (result.error !== undefined) {
      return { kind: 'thrown', thrown: await this.readError(ctx, result.error) };
    }
    const reply = result.value;
    try {
      const kind = readString(ctx, reply, 'kind');
      const payload = readString(ctx, reply, 'payload') ?? '';
      if (kind === 'result') return { kind: 'result', json: payload };
      return { kind: 'thrown', thrown: parseThrown(payload) };
    } finally {
      reply.dispose();
    }
  }
}

/** Runs a QuickJS call, turning a host-level exception into a HostFault. */
async function guard<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new HostFault(error);
  }
}

/** V8's own stack overflow, as a host error or as reported from inside the sandbox. */
function isHostStackOverflow(error: unknown): boolean {
  if (error instanceof RangeError) return /call stack/i.test(error.message);
  const thrown = error as ThrownError;
  return thrown.name === 'RangeError' && thrown.message === 'Maximum call stack size exceeded';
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

function toPrimitive(ctx: QuickJSAsyncContext, handle: QuickJSHandle): BridgeValue {
  switch (ctx.typeof(handle)) {
    case 'string':
      return ctx.getString(handle);
    case 'number':
      return ctx.getNumber(handle);
    case 'boolean':
      return ctx.sameValue(handle, ctx.true);
    case 'undefined':
      return undefined;
    default:
      // Objects, functions and symbols never cross: arguments are copied primitives (REQ-SCR-004).
      return ctx.sameValue(handle, ctx.null) ? null : REJECTED;
  }
}

function toHandle(ctx: QuickJSAsyncContext, value: string | null | undefined): QuickJSHandle {
  if (value === undefined) return ctx.undefined;
  if (value === null) return ctx.null;
  return ctx.newString(value);
}

/** Defines `__spurHost`, the bridge object, with one function per host capability. */
function installBridge(ctx: QuickJSAsyncContext, bridge: RunBridge): void {
  const host = ctx.newObject();
  // SPEC-Q-235: a host stack overflow in a callback must not become a catchable script error.
  const watch = <T>(fn: () => T): T => {
    try {
      const value = fn();
      if (value instanceof Promise) {
        return value.catch((error: unknown) => {
          if (isHostStackOverflow(error)) bridge.hostStackOverflow = true;
          throw error;
        }) as T;
      }
      return value;
    } catch (error) {
      if (isHostStackOverflow(error)) bridge.hostStackOverflow = true;
      throw error;
    }
  };
  const sync = (name: string, fn: (args: BridgeValue[]) => string | null | undefined) => {
    const f = ctx.newFunction(name, (...args) =>
      watch(() => toHandle(ctx, fn(args.map((h) => toPrimitive(ctx, h))))),
    );
    ctx.setProp(host, name, f);
    f.dispose();
  };
  const async = (name: string, fn: (args: BridgeValue[]) => Promise<string | null | undefined>) => {
    const f = ctx.newAsyncifiedFunction(name, (...args) =>
      watch(async () => {
        const values = args.map((h) => toPrimitive(ctx, h));
        return toHandle(ctx, await fn(values));
      }),
    );
    ctx.setProp(host, name, f);
    f.dispose();
  };
  sync('lookup', (args) => bridge.lookup(args));
  sync('reverse', (args) => bridge.reverse(args));
  sync('now', () => bridge.now());
  sync('chain', () => {
    bridge.chain();
    return undefined;
  });
  sync('log', (args) => {
    bridge.log(args);
    return undefined;
  });
  async('counterNext', (args) => bridge.counterNext(args));
  async('stateGet', (args) => bridge.stateGet(args));
  async('stateSet', async (args) => {
    await bridge.stateSet(args);
    return undefined;
  });
  async('stateDelete', async (args) => {
    await bridge.stateDelete(args);
    return undefined;
  });
  ctx.setProp(ctx.global, '__spurHost', host);
  host.dispose();
}
