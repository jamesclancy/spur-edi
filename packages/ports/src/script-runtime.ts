import type { Editype } from '@spur/domain';
import type { CompiledMappingBundle } from './config.ts';
import type { SideEffects, StateEntry } from './tracking.ts';

// The ScriptRuntime port (Q-003, ADR-004). WP-202 implements it on QuickJS; isolated-vm is the
// fallback behind the same interface. A script never writes to a store: its side effects come
// back buffered in ScriptResult and the translate job commits them (REQ-SCR-006).

/** Per-document limits (REQ-SCR-003). Defaults: 64 MB, 5 000 ms, 1 MB, 10 000, 5, 1 000. */
export interface ScriptLimits {
  memoryBytes: number;
  cpuMillis: number;
  stackBytes: number;
  maxOutputDocuments: number;
  maxChainDepth: number;
  maxStateWrites: number;
}

/** What the runtime executes: a published mapping or a hook script (REQ-SCR-012). */
export type ScriptBundle = Pick<
  CompiledMappingBundle,
  'mappingVersionId' | 'compiledJs' | 'sourceMap' | 'sdkVersion' | 'sourceHash'
> & { kind: 'mapping' | 'hook' };

/** A JSON document tree; crosses the sandbox boundary once in and once out (REQ-SCR-005). */
export type ScriptTree = unknown;

export interface ScriptDocument {
  editype: Editype;
  messageType: string;
  tree: ScriptTree;
}

export interface ScriptPartnerInfo {
  code: string;
  name: string;
  attributes: Record<string, unknown>;
}

export interface ScriptIdentifier {
  qualifier: string;
  value: string;
}

/** Read-only context data behind `ctx.route`, `ctx.partners` and `ctx.envelope`. */
export interface ScriptContextData {
  route: { code: string };
  partners: { from: ScriptPartnerInfo; to: ScriptPartnerInfo };
  envelope: {
    controlRef?: string;
    test: boolean;
    sender?: ScriptIdentifier;
    receiver?: ScriptIdentifier;
  };
}

/** The three kinds of hook script (REQ-SCR-012, CR-030). Must equal `HookKind` in `@spur/mapping-sdk`. */
export type HookKind = 'outboundFilename' | 'routeFilter' | 'envelopeOverride';

/** What a filename hook sees about the outbound file: the SDK's `HookFileInfo` as plain data (CR-030). */
export interface HookFileInfoData {
  editype: Editype;
  messageType: string;
  artifactId: string;
  controlRef?: string;
  businessRef?: string;
  /** From `ctx.emit(doc, { filenameHint })`. */
  filenameHint?: string;
  /** The channel template's rendered name, when the channel has one. */
  templateName?: string;
}

export interface ScriptInput {
  /** The input document artifact; counter allocations are keyed by it (REQ-SCR-007). */
  artifactId: string;
  document: ScriptDocument;
  context: ScriptContextData;
  /** 0 for a direct translation, +1 per `ctx.chain` hop (limit `maxChainDepth`). */
  chainDepth: number;
  /** Seed for the replaced `Math.random` (REQ-SCR-004, REQ-SCR-009). */
  randomSeed: string;
  /**
   * Present when `bundle.kind === 'hook'` (CR-030). `document` carries the document for
   * `routeFilter` and `envelopeOverride`; `file` describes the outbound file for
   * `outboundFilename`. A hook bundle's default export must be a `defineHook` result whose `kind`
   * matches `hook.kind`; otherwise the outcome is `MAPPING_ERROR`.
   */
  hook?: { kind: HookKind; file?: HookFileInfoData };
}

/**
 * Everything the sandbox may call back into (REQ-SCR-004). Reads only: code lists, counter and
 * state reads, the run clock and log. No method writes to the tracking store.
 */
export interface ScriptHost {
  codes: {
    lookup(list: string, key: string, column?: string): string | null;
    reverse(list: string, value: string, column?: string): string | null;
  };
  counters: {
    /** Current value, or null if the counter was never allocated. */
    read(key: string): Promise<bigint | null>;
    /** A value already allocated to this artifact and call index, for an idempotent retry. */
    allocation(artifactId: string, key: string, callIndex: number): Promise<bigint | null>;
  };
  state: {
    get(namespace: string, key: string): Promise<StateEntry | null>;
  };
  /** ISO instant of the run clock; backs `ctx.now()` and the replaced `Date`. */
  now(): string;
  log(entry: ScriptLogEntry): void;
}

export interface ScriptLogEntry {
  level: 'info' | 'warn';
  message: string;
  data?: Record<string, unknown>;
}

/** A document from `ctx.emit` (`emitted`) or returned from `map` (`outputs`). */
export interface ScriptOutputDocument extends ScriptDocument {
  toPartner?: string;
  businessRef?: string;
  filenameHint?: string;
}

/** A document from `ctx.chain`, run through another translation. */
export interface ScriptChainedDocument extends ScriptDocument {
  alt?: string;
}

/** Where a script error came from, after source-map translation (REQ-SCR-008). */
export interface ScriptSourceLocation {
  file: string;
  line: number;
  column: number;
}

export type ScriptOutcome =
  | { kind: 'ok' }
  | { kind: 'skip'; reason: string }
  | { kind: 'fail'; tenantCode: string; message: string }
  | {
      kind: 'error';
      code:
        | 'MAPPING_ERROR'
        | 'MAPPING_TIMEOUT'
        | 'MAPPING_MEMORY'
        | 'MAPPING_LIMIT'
        | 'FIELD_MISSING';
      message: string;
      location?: ScriptSourceLocation;
    };

export interface ScriptResult {
  outcome: ScriptOutcome;
  outputs: ScriptOutputDocument[];
  emitted: ScriptOutputDocument[];
  chained: ScriptChainedDocument[];
  businessRef?: string;
  /**
   * The hook's return value, for a hook bundle (CR-030): a filename, a predicate or envelope
   * field overrides. The runtime validates it against `input.hook.kind`; an invalid value is
   * `MAPPING_ERROR` with the hook's source location.
   */
  hookValue?: string | boolean | Record<string, string>;
  logs: ScriptLogEntry[];
  /** Buffered; the caller commits them with TrackingStore.commitSideEffects, or drops them. */
  sideEffects: SideEffects;
}

export interface ScriptRuntime {
  // QuickJS WASM by default; isolated-vm fallback (ADR-004)
  open(limits: ScriptLimits): Promise<ScriptSession>; // one per translate job, reused across a chunk
}

export interface ScriptSession {
  run(bundle: ScriptBundle, input: ScriptInput, host: ScriptHost): Promise<ScriptResult>; // fresh context per document; side effects buffered in the result
  close(): Promise<void>;
}
