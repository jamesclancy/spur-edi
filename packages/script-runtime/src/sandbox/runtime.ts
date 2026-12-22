import { editypeSchema, SpurError } from '@spur/domain';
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
import { MINIMAL_PRELUDE } from './minimal-prelude.ts';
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

/** File names the host gives its own scripts; only `mapping.js` frames are source-mapped. */
const BOOTSTRAP_FILE = 'spur-bootstrap.js';
const PRELUDE_FILE = 'spur-prelude.js';
const INVOKE_FILE = 'spur-invoke.js';

export interface QuickJsRuntimeOptions {
  /**
   * Monotonic milliseconds for the CPU budget (REQ-SCR-003). Defaults to `performance.now()`;
   * engine code keeps `Date.now()` out (REQ-CON-006).
   */
  timer?: () => number;
  /** The in-sandbox SDK runtime (the prelude slot, see README). Defaults to `MINIMAL_PRELUDE`. */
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
  const prelude = options.prelude ?? MINIMAL_PRELUDE;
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
  startedAt: number;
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
    if (run.bridge.fatal !== undefined || run.timedOut) return true;
    const used = this.timer() - run.startedAt - run.bridge.hostWaitMs;
    if (used > this.limits.cpuMillis) run.timedOut = true;
    return run.timedOut;
  }

  private async runOne(
    bundle: ScriptBundle,
    input: ScriptInput,
    host: ScriptHost,
  ): Promise<ScriptResult> {
    if (this.closed) throw new SpurError('INTERNAL', 'The script session is closed');
    check(bundleSchema, bundle, 'script bundle');
    check(inputSchema, input, 'script input');
    const nowIso = host.now();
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
      readOnly: bundle.kind === 'hook',
      timer: this.timer,
    });
    const run: RunState = { startedAt: this.timer(), bridge, timedOut: false };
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
        if (thrown !== undefined && memoryBreach(thrown) === undefined) {
          throw new SpurError('INTERNAL', 'The SDK prelude failed to load');
        }
      }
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
      if (!(error instanceof HostFault)) throw error;
      fault = error.error;
    } finally {
      this.current = undefined;
      if (fault === undefined) ctx.dispose();
    }

    let outcome: ScriptResult['outcome'];
    if (fault !== undefined) {
      // SPEC-Q-235: a host stack overflow inside the WASM leaves the instance inconsistent: drop
      // it and start a fresh one for the next document (REQ-SCR-003, Q-228).
      this.runtime = undefined;
      this.module = undefined;
      if (!isHostStackOverflow(fault)) {
        throw new SpurError('INTERNAL', 'The script sandbox failed', { cause: fault });
      }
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
    return readError(ctx, result.error);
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
    if (result.error !== undefined) return { kind: 'thrown', thrown: readError(ctx, result.error) };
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

function isHostStackOverflow(error: unknown): boolean {
  return error instanceof RangeError && /call stack/i.test(error.message);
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

/** Reads an error handle without running script code: own data properties only. */
function readError(ctx: QuickJSAsyncContext, handle: QuickJSHandle): ThrownError {
  try {
    if (ctx.typeof(handle) !== 'object') return {};
    return {
      name: readString(ctx, handle, 'name'),
      message: readString(ctx, handle, 'message'),
      stack: readString(ctx, handle, 'stack'),
      code: readString(ctx, handle, 'code'),
    };
  } catch {
    return {};
  } finally {
    handle.dispose();
  }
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
  const sync = (name: string, fn: (args: BridgeValue[]) => string | null | undefined) => {
    const f = ctx.newFunction(name, (...args) =>
      toHandle(ctx, fn(args.map((h) => toPrimitive(ctx, h)))),
    );
    ctx.setProp(host, name, f);
    f.dispose();
  };
  const async = (name: string, fn: (args: BridgeValue[]) => Promise<string | null | undefined>) => {
    const f = ctx.newAsyncifiedFunction(name, async (...args) => {
      const values = args.map((h) => toPrimitive(ctx, h));
      return toHandle(ctx, await fn(values));
    });
    ctx.setProp(host, name, f);
    f.dispose();
  };
  sync('lookup', (args) => bridge.lookup(args));
  sync('reverse', (args) => bridge.reverse(args));
  sync('now', () => bridge.now());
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
