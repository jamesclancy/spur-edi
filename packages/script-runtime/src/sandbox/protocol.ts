import type { MessagePort } from 'node:worker_threads';
import type { ThrownError } from './result.ts';

// The messages between a session (main thread) and its worker thread (Q-237, Q-235). The host
// validates every worker message with Zod (messages.ts) before acting on it. This file
// is loaded by the worker too, so it imports types only and holds no logic.

/** Slots of the session's shared `Int32Array`. */
export const SIGNAL_REPLY = 0;
/** Non-zero: the host wants the run stopped (CPU budget, a fatal bridge breach, a host failure). */
export const SIGNAL_INTERRUPT = 1;
/**
 * Q-288: the worker thread's own CPU microseconds since the mapping phase started, written by the
 * worker (`process.threadCpuUsage()`) between bytecode steps and read by the host with
 * `Atomics.load` for the REQ-SCR-003 `cpuMillis` budget. Saturates at the largest Int32 (35 min).
 */
export const SIGNAL_CPU_MICROS = 2;
export const SIGNAL_SLOTS = 3;

/** Q-288: the worker publishes its thread CPU time at most this often, in milliseconds. */
export const CPU_PUBLISH_INTERVAL_MILLIS = 1;

/** The bridge functions the sandbox sees on `__spurHost`; each one is a blocking hop to the host. */
export const BRIDGE_FUNCTIONS = [
  'lookup',
  'reverse',
  'now',
  'chain',
  'log',
  'counterNext',
  'stateGet',
  'stateSet',
  'stateDelete',
] as const;
export type BridgeFunction = (typeof BRIDGE_FUNCTIONS)[number];

/** Arguments a bridge call may carry; the worker refuses more before anything is sent. */
export const MAX_BRIDGE_ARGS = 8;

/** Bytes in one WebAssembly memory page. */
export const WASM_PAGE_BYTES = 65_536;
/** The QuickJS build's initial memory (its INITIAL_MEMORY of 16 MB), in pages. */
export const WASM_INITIAL_PAGES = 256;

/**
 * SPEC-Q-247: the most WebAssembly pages a session's QuickJS instance may use: its initial memory
 * plus `memoryBytes`. QuickJS's own `setMemoryLimit` only refuses single allocations larger than
 * the limit in this build (it has no `malloc_usable_size`), so this cap is what holds the
 * REQ-SCR-003 memory limit.
 */
export const wasmMaximumPages = (memoryBytes: number): number =>
  WASM_INITIAL_PAGES + Math.ceil(memoryBytes / WASM_PAGE_BYTES);

/** Q-235: a bridge call needs `stackBytes / BRIDGE_STACK_RESERVE_DIVISOR` of stack left. */
export const BRIDGE_STACK_RESERVE_DIVISOR = 16;

/** A hop the worker makes at the end of the setup: the mapping's own budget starts on the host. */
export const START_MAPPING = 'startMapping';

export interface WorkerConfig {
  wasmModule: WebAssembly.Module;
  memoryBytes: number;
  stackBytes: number;
  prelude: string;
  seal: string;
  scriptFilename: string;
  signal: SharedArrayBuffer;
  /** The worker reads hop replies from this port with `receiveMessageOnPort`. */
  replies: MessagePort;
}

/**
 * Argument of a bridge call: a copied string, finite number, boolean, null or undefined, or
 * `{ rejected: true }` for anything else (objects, functions, symbols, BigInt, NaN, Infinity).
 */
export type WireValue = string | number | boolean | null | undefined | { rejected: true };

export type HostMessage = {
  type: 'run';
  id: number;
  bootstrap: string;
  compiledJs: string;
  inputJson: string;
};

export type WorkerMessage =
  | { type: 'ready' }
  | { type: 'call'; id: number; fn: BridgeFunction | typeof START_MAPPING; args: WireValue[] }
  | { type: 'done'; id: number; report: RunReport };

/** What the worker saw; the host turns it into an outcome. */
export interface RunReport {
  /** The bootstrap, prelude or seal threw. */
  setupThrown?: ThrownError;
  /** The bundle or the prelude's entry threw. */
  thrown?: ThrownError;
  /** The prelude's JSON result. */
  json?: string;
  /** A bridge call was made with the script's stack nearly exhausted (Q-235): `MAPPING_MEMORY`. */
  stackBreach?: boolean;
  /** V8's own stack ran out inside the worker (a fallback, see README): the worker is replaced. */
  hostStackOverflow?: boolean;
  /** The instance needed memory past its cap and got none (SPEC-Q-247): the worker is replaced. */
  memoryCapped?: boolean;
  /** The instance trapped after hitting the cap (SPEC-Q-247). */
  instanceFault?: boolean;
}

export type HopReply =
  { ok: true; value: string | null | undefined } | { ok: false; name: string; message: string };
