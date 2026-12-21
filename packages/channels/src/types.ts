// Type-only import: `Readable` is the stream type section 11 names. No stream is created here.
import type { Readable } from 'node:stream';
import type { Direction } from '@spur/domain';
import type { Clock, CompiledChannel } from '@spur/ports';
import type { ZodType } from 'zod';

/** Secret values of one channel, read from the SecretStore. Never logged or stored elsewhere. */
export type Secrets = Record<string, string>;

/** One write-only secret field of a channel type (REQ-CH-004). */
export interface SecretField {
  name: string;
  required: boolean;
  /** Short label for the API and UI. Never a value. */
  description?: string;
}

/**
 * Structured log sink for channel code (REQ-CON-008). Never pass payload content or secret
 * values. `metric` is the hook for section 16 metrics such as `ChannelPollFailures`.
 */
export interface ChannelLogger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
  metric?(name: string, value: number, dimensions?: Record<string, string>): void;
}

/** What an adapter gets for one poll or send. */
export interface ChannelCtx {
  tenantId: string;
  channel: CompiledChannel;
  runId: string;
  clock: Clock;
  logger: ChannelLogger;
  signal: AbortSignal;
}

/** A file listed on a pull channel (section 11). */
export interface IncomingFile {
  remoteId: string;
  name: string;
  size?: number;
  modifiedAt?: Date;
  open(): Promise<Readable>;
  meta?: Record<string, string>;
}

/** A file handed to an outbound adapter by the deliver stage. */
export interface OutgoingFile {
  artifactId: string;
  /** Final remote name, already rendered from the filename template. */
  filename: string;
  size: number;
  /** Lower-case hex SHA-256 of the bytes. */
  sha256: string;
  open(): Promise<Readable>;
}

/** What an outbound adapter reports after a send. */
export interface SendReceipt {
  remoteName: string;
  remoteId?: string;
  bytes: number;
  startedAt: Date;
  completedAt: Date;
  /**
   * True when the final name already existed with the same size and nothing was written
   * (REQ-ENG-006: delivery is at least once, a repeat is skipped).
   */
  alreadyPresent?: boolean;
  /** Artifact id of the stored response body (`http-out` with `storeResponse`, REQ-CH-009). */
  responseArtifactId?: string;
}

/** Matches GraphQL `ChannelTestResult` in apps/api/schema.graphql. */
export interface ChannelTestResult {
  ok: boolean;
  latencyMs: number | null;
  errorCode: string | null;
  message: string | null;
}

/** Inbound adapter, as section 11, plus the write-only secret fields (REQ-CH-004). */
export interface InboundChannelAdapter<S> {
  type: string;
  settings: ZodType<S>;
  secretFields: readonly SecretField[];
  poll?(ctx: ChannelCtx, s: S, secrets: Secrets): AsyncIterable<IncomingFile>;
  afterStore?(file: IncomingFile, s: S, secrets: Secrets): Promise<void>;
  test(s: S, secrets: Secrets): Promise<ChannelTestResult>;
}

/** Outbound adapter, as section 11, plus secret fields and rename support (REQ-CH-001). */
export interface OutboundChannelAdapter<S> {
  type: string;
  settings: ZodType<S>;
  secretFields: readonly SecretField[];
  /** True when the protocol can upload to a temporary name and rename (REQ-CH-001, REQ-ENG-006). */
  supportsRename: boolean;
  send(ctx: ChannelCtx, file: OutgoingFile, s: S, secrets: Secrets): Promise<SendReceipt>;
  test(s: S, secrets: Secrets): Promise<ChannelTestResult>;
}

// The registry stores adapters of any settings type; `S` is erased there and recovered by
// parsing with the adapter's own schema. `unknown` would not do: method parameters typed
// `unknown` reject every concrete adapter.
// biome-ignore lint/suspicious/noExplicitAny: settings type is erased in the registry (see above).
export type AnyInboundAdapter = InboundChannelAdapter<any>;
// biome-ignore lint/suspicious/noExplicitAny: settings type is erased in the registry (see above).
export type AnyOutboundAdapter = OutboundChannelAdapter<any>;
export type AnyChannelAdapter = AnyInboundAdapter | AnyOutboundAdapter;

export type ChannelDirection = Direction;
