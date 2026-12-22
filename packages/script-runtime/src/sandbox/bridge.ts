import type {
  CounterCall,
  ScriptHost,
  ScriptLimits,
  ScriptLogEntry,
  StateWrite,
} from '@spur/ports';
import { z } from 'zod';

/** Q-228 point 3: log entries kept per document. */
export const MAX_LOG_ENTRIES = 1_000;
/** Q-228 point 3: UTF-8 bytes of log text (message plus data JSON) kept per document. */
export const MAX_LOG_BYTES = 1_048_576;
/** `StateEntry.value`: at most 64 KB serialized. */
export const MAX_STATE_VALUE_BYTES = 65_536;

const MAX_NAME = 512;

/** A breach that ends the run whatever the script does next (REQ-SCR-003, REQ-SCR-012). */
export interface Fatal {
  code: 'MAPPING_ERROR' | 'MAPPING_LIMIT';
  message: string;
}

/** Stands for an argument that was not a primitive; every schema rejects it. */
export const REJECTED: unique symbol = Symbol('spur.bridge.rejected');

/** A primitive that crossed the bridge; handles never do (REQ-SCR-004). */
export type BridgeValue = string | number | boolean | null | undefined | typeof REJECTED;

const name = z.string().min(1).max(MAX_NAME);
const optionalName = name.optional();
const lookupArgs = z.tuple([name, z.string().max(MAX_NAME * 8), optionalName]);
const stateKeyArgs = z.tuple([name, name]);
const stateSetArgs = z.tuple([
  name,
  name,
  z.string().max(MAX_STATE_VALUE_BYTES),
  z.number().int().positive().optional(),
]);
const logArgs = z.tuple([z.enum(['info', 'warn']), z.string(), z.string().optional()]);
const logData = z.record(z.string(), z.unknown());

/** The only text a script sees when a host method fails. */
export const HOST_FAILED = 'A host service failed; the document will be retried';

/** Rejected bridge input: thrown into the sandbox as a TypeError. */
export class BridgeArgumentError extends TypeError {}

function parse<T>(schema: z.ZodType<T>, args: BridgeValue[], fn: string): T {
  const parsed = schema.safeParse(args);
  if (parsed.success) return parsed.data;
  throw new BridgeArgumentError(`Invalid arguments to ${fn}`);
}

const utf8Bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

export interface BridgeOptions {
  host: ScriptHost;
  limits: ScriptLimits;
  artifactId: string;
  chainDepth: number;
  /** Hook bundles: no counter allocations or state writes (REQ-SCR-012). */
  readOnly: boolean;
  timer: () => number;
}

interface CachedState {
  version: number | null;
  /** JSON text the script sees, or null when the entry does not exist (or was deleted). */
  json: string | null;
}

/**
 * Host side of one document's run: the only things the sandbox can call (REQ-SCR-004). It reads
 * through `ScriptHost`, buffers counter calls and state writes (REQ-SCR-006), enforces the state
 * write limit and the hook read-only rule, and caps the logs (Q-228).
 */
export class RunBridge {
  fatal: Fatal | undefined;
  /** A `ScriptHost` method threw or rejected; the run ends with SpurError INTERNAL. */
  hostFailure: { error: unknown } | undefined;
  /** The host's own stack overflowed in a bridge call (Q-235): the instance must be dropped. */
  hostStackOverflow = false;
  /** Milliseconds spent awaiting async host reads, not charged to the CPU budget. */
  hostWaitMs = 0;
  readonly counters: CounterCall[] = [];
  readonly state: StateWrite[] = [];
  private readonly logs: ScriptLogEntry[] = [];
  private logBytes = 0;
  private droppedLogs = 0;
  private readonly counterBase = new Map<string, bigint>();
  private readonly counterCalls = new Map<string, number>();
  private readonly freshCounters = new Map<string, number>();
  private readonly stateCache = new Map<string, CachedState>();

  private readonly options: BridgeOptions;

  constructor(options: BridgeOptions) {
    this.options = options;
  }

  lookup(args: BridgeValue[]): string | null {
    const [list, key, column] = parse(lookupArgs, args, 'codes.lookup');
    return this.call(() => this.options.host.codes.lookup(list, key, column));
  }

  reverse(args: BridgeValue[]): string | null {
    const [list, value, column] = parse(lookupArgs, args, 'codes.reverse');
    return this.call(() => this.options.host.codes.reverse(list, value, column));
  }

  now(): string {
    return this.call(() => this.options.host.now());
  }

  /** `ctx.counters.next`: an idempotent allocation per artifact, key and call index (REQ-SCR-007). */
  async counterNext(args: BridgeValue[]): Promise<string> {
    const [key] = parse(z.tuple([name]), args, 'counters.next');
    this.refuseInHook('allocate counters');
    const callIndex = this.counterCalls.get(key) ?? 0;
    this.counterCalls.set(key, callIndex + 1);
    const { host, artifactId } = this.options;
    let value = await this.wait(() => host.counters.allocation(artifactId, key, callIndex));
    if (value === null) {
      let base = this.counterBase.get(key);
      if (base === undefined) {
        base = (await this.wait(() => host.counters.read(key))) ?? 0n;
        this.counterBase.set(key, base);
      }
      // Numbers after the counter's current value, one per call that found no allocation.
      const fresh = (this.freshCounters.get(key) ?? 0) + 1;
      this.freshCounters.set(key, fresh);
      value = base + BigInt(fresh);
    }
    this.counters.push({ key, callIndex, value });
    return value.toString();
  }

  /** `ctx.state.get`: reads see this document's own buffered writes. Returns JSON text or null. */
  async stateGet(args: BridgeValue[]): Promise<string | null> {
    const [namespace, key] = parse(stateKeyArgs, args, 'state.get');
    return (await this.cachedState(namespace, key)).json;
  }

  async stateSet(args: BridgeValue[]): Promise<void> {
    const [namespace, key, json, ttlSeconds] = parse(stateSetArgs, args, 'state.set');
    this.refuseInHook('write state');
    if (utf8Bytes(json) > MAX_STATE_VALUE_BYTES) {
      throw new BridgeArgumentError(`A state value is limited to ${MAX_STATE_VALUE_BYTES} bytes`);
    }
    let value: unknown;
    try {
      value = JSON.parse(json);
    } catch {
      throw new BridgeArgumentError('A state value must be JSON');
    }
    this.countStateWrite();
    const cached = await this.cachedState(namespace, key);
    this.state.push({
      op: 'set',
      namespace,
      key,
      value,
      ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
      expectVersion: cached.version,
    });
    cached.json = json;
  }

  async stateDelete(args: BridgeValue[]): Promise<void> {
    const [namespace, key] = parse(stateKeyArgs, args, 'state.delete');
    this.refuseInHook('write state');
    this.countStateWrite();
    const cached = await this.cachedState(namespace, key);
    this.state.push({ op: 'delete', namespace, key, expectVersion: cached.version });
    cached.json = null;
  }

  /**
   * `ctx.chain` reports each call here first, so the limit holds even if the script catches the
   * error (Q-228, CR-026).
   */
  chain(): void {
    const { chainDepth, limits } = this.options;
    if (chainDepth < limits.maxChainDepth) return;
    this.fatal ??= {
      code: 'MAPPING_LIMIT',
      message: `ctx.chain at chain depth ${chainDepth} exceeds the limit of ${limits.maxChainDepth} (limit maxChainDepth)`,
    };
    throw new Error(this.fatal.message);
  }

  /** Keeps entries up to the Q-228 caps; later ones are only counted. */
  log(args: BridgeValue[]): void {
    const [level, message, dataJson] = parse(logArgs, args, 'log');
    const bytes = utf8Bytes(message) + (dataJson === undefined ? 0 : utf8Bytes(dataJson));
    if (this.logs.length >= MAX_LOG_ENTRIES || this.logBytes + bytes > MAX_LOG_BYTES) {
      this.droppedLogs += 1;
      return;
    }
    let data: Record<string, unknown> | undefined;
    if (dataJson !== undefined) {
      try {
        data = logData.parse(JSON.parse(dataJson));
      } catch {
        throw new BridgeArgumentError('Log data must be a JSON object');
      }
    }
    this.logBytes += bytes;
    this.keepLog(data === undefined ? { level, message } : { level, message, data });
  }

  /** The kept logs, plus one warning with the dropped count when the caps were hit (Q-228). */
  finishLogs(): ScriptLogEntry[] {
    if (this.droppedLogs > 0) {
      this.keepLog({
        level: 'warn',
        message: `Dropped ${this.droppedLogs} log entries over the per-document cap of ${MAX_LOG_ENTRIES} entries and ${MAX_LOG_BYTES} bytes`,
        data: { dropped: this.droppedLogs },
      });
      this.droppedLogs = 0;
    }
    return this.logs;
  }

  private keepLog(entry: ScriptLogEntry): void {
    this.logs.push(entry);
    this.call(() => this.options.host.log(entry));
  }

  private refuseInHook(what: string): void {
    if (!this.options.readOnly) return;
    this.fatal ??= {
      code: 'MAPPING_ERROR',
      message: `A hook script cannot ${what}; hooks get a read-only context (REQ-SCR-012)`,
    };
    throw new Error(this.fatal.message);
  }

  private countStateWrite(): void {
    const limit = this.options.limits.maxStateWrites;
    if (this.state.length < limit) return;
    this.fatal ??= {
      code: 'MAPPING_LIMIT',
      message: `The mapping made more than ${limit} state writes (limit maxStateWrites)`,
    };
    throw new Error(this.fatal.message);
  }

  private async cachedState(namespace: string, key: string): Promise<CachedState> {
    const id = `${namespace}\u0000${key}`;
    let cached = this.stateCache.get(id);
    if (cached === undefined) {
      const entry = await this.wait(() => this.options.host.state.get(namespace, key));
      cached =
        entry === null
          ? { version: null, json: null }
          : { version: entry.version, json: JSON.stringify(entry.value) ?? null };
      this.stateCache.set(id, cached);
    }
    return cached;
  }

  /**
   * Runs a `ScriptHost` method. A host failure (a store outage, a bug) is not the script's error:
   * it is recorded, the run is interrupted, and `run` throws SpurError INTERNAL with it as the
   * cause. The script sees only a generic message, never the host's text.
   */
  private call<T>(fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      throw this.hostFailed(error);
    }
  }

  private async wait<T>(read: () => Promise<T>): Promise<T> {
    const started = this.options.timer();
    try {
      return await read();
    } catch (error) {
      throw this.hostFailed(error);
    } finally {
      this.hostWaitMs += this.options.timer() - started;
    }
  }

  private hostFailed(error: unknown): Error {
    if (this.hostFailure === undefined) this.hostFailure = { error };
    return new Error(HOST_FAILED);
  }
}
