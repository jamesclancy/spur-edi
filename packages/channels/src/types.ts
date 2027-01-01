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
  /** Set by `pollChannel` for the poll's duration; absent outside a poll. */
  poll?: PollScope;
}

/**
 * Poll memory for adapters that list whole mail messages and yield their parts (WP-406): they
 * remember messages they skip or leave, so a later poll does not download them again (Q-049).
 */
export interface PollScope {
  isRemembered(remoteId: string, size?: number, modifiedAt?: Date): Promise<boolean>;
  remember(remoteId: string, size?: number, modifiedAt?: Date): Promise<void>;
  /** Counts a listed message skipped by the adapter in the poll summary. */
  skipped(reason: 'empty' | 'sender' | 'filtered' | 'remembered' | 'limit'): void;
  /** A value the adapter kept between polls, such as the `database` watermark (WP-707). */
  getValue(name: string): Promise<unknown>;
  /** Keeps a small JSON value for later polls of this channel. */
  putValue(name: string, value: unknown): Promise<void>;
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
  /**
   * Values of the REQ-CH-001 placeholders that the deliver stage knows, for templates an
   * adapter renders at send time (the `smtp` subject, WP-406). SPEC-Q-131
   */
  templateValues?: {
    partner?: string | undefined;
    messageType?: string | undefined;
    controlRef?: string | undefined;
    businessRef?: string | undefined;
  };
  /** Final remote name, already rendered from the filename template. */
  filename: string;
  /** Media type of the bytes, when the deliver stage knows it (the `smtp` attachment). */
  contentType?: string;
  size: number;
  /** Lower-case hex SHA-256 of the bytes. */
  sha256: string;
  /**
   * True when an earlier attempt may have sent this artifact. Only then may an adapter skip the
   * send because the final name exists with the same size: otherwise that is another file
   * (REQ-ENG-006).
   */
  mayHaveSent?: boolean;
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
   * (REQ-ENG-006: delivery is at least once, a repeat is skipped). Only with `mayHaveSent`.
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

/**
 * The channel a connection test runs for, given by `testChannel` when it has a logger, so an
 * adapter can log what it refused with the channel id (WP-414). Optional: tests call adapters
 * without it.
 */
export interface ChannelTestCtx {
  channelId: string;
  channelType: string;
  logger: ChannelLogger;
}

/** Inbound adapter, as section 11, plus the write-only secret fields (REQ-CH-004). */
export interface InboundChannelAdapter<S> {
  type: string;
  settings: ZodType<S>;
  secretFields: readonly SecretField[];
  /**
   * WP-844: set when this deployment cannot run the type (`as2` without Transfer Family). Saving a
   * channel of the type is refused with this reason, and `test` and `send` throw CONFIG_INVALID.
   */
  unavailable?: string;
  poll?(ctx: ChannelCtx, s: S, secrets: Secrets): AsyncIterable<IncomingFile>;
  afterStore?(file: IncomingFile, s: S, secrets: Secrets): Promise<void>;
  test(s: S, secrets: Secrets, ctx?: ChannelTestCtx): Promise<ChannelTestResult>;
}

/** Outbound adapter, as section 11, plus secret fields and rename support (REQ-CH-001). */
export interface OutboundChannelAdapter<S> {
  type: string;
  settings: ZodType<S>;
  secretFields: readonly SecretField[];
  /** As on the inbound adapter (WP-844). */
  unavailable?: string;
  /** True when the protocol can upload to a temporary name and rename (REQ-CH-001, REQ-ENG-006). */
  supportsRename: boolean;
  send(ctx: ChannelCtx, file: OutgoingFile, s: S, secrets: Secrets): Promise<SendReceipt>;
  test(s: S, secrets: Secrets, ctx?: ChannelTestCtx): Promise<ChannelTestResult>;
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
