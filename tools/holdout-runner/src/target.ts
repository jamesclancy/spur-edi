import type { TwinValues } from './bindings.ts';
import type { FaultStep } from './faults.ts';
import type { TwinDrivers } from './local/twins/driver.ts';

/** An outbound file a twin holds. */
export interface OutboundFile {
  name: string;
  bytes: Uint8Array;
  /** The request an `http-out` twin captured: its method and headers (CR-037 section 8). */
  http?: { method: string; headers: Readonly<Record<string, string>> };
}

/**
 * The `http` options of a drop on an `http-in` channel (CR-037 section 8). Given, the drop
 * returns the route's answer whatever its status; the step judges it.
 */
export interface HttpDropOptions {
  auth?: 'secret' | 'none' | 'wrong' | undefined;
  headers?: Readonly<Record<string, string>> | undefined;
  idempotencyKey?: string | undefined;
}

/** What an `http-in` route answered a drop: its status and `artifactId`, never printed. */
export interface DropAnswer {
  status: number;
  artifactId?: string | undefined;
}

/** What the runner reads of an artifact of the scenario's tenant (lower-case enum values). */
export interface ArtifactView {
  /** The artifact's id: operator actions pass it to the API (CR-037 section 9). Never printed. */
  id?: string | undefined;
  kind: string;
  direction: string;
  status: string;
  stage: string;
  ackState: string;
  /** When the partner's acknowledgement is due (REQ-ACK-004), for an `expected` one. */
  ackDueAt?: string | undefined;
  filename?: string | undefined;
  messageType?: string | undefined;
  businessRef?: string | undefined;
  controlRef?: string | undefined;
  /** Code of the artifact's channel. */
  channel?: string | undefined;
  errorCode?: string | undefined;
  tenantCode?: string | undefined;
  /**
   * The artifact's events (WP-314h), read only when asked for: level, code, and the data with its
   * values as strings, for matching only. Messages are never read; data values are never printed.
   */
  events?: EventView[] | undefined;
}

/** One artifact event as the runner matches it (CR-037 section 13 `expect.events`). */
export interface EventView {
  level: string;
  code?: string | undefined;
  data: Record<string, string>;
}

/** A run of the scenario's tenant (CR-037 section 13 `expect.runs`); a run carries no channel. */
export interface RunView {
  trigger: string;
  status: string;
  /** The code of the run's route, when it has one. */
  route?: string | undefined;
}

/** A channel's health (REQ-CH-011), as the worker's channel state store keeps it. */
export interface ChannelHealthView {
  consecutiveFailures: number;
  lastSuccess: boolean;
  /** The code of the latest failure. */
  lastErrorCode?: string | undefined;
}

/** One archive copy of a channel's file (REQ-CH-012): its key's last segment, and its bytes. */
export interface ArchiveCopy {
  /** `<filename>` or `<filename>.<artifactId>` (section 7). Never printed. */
  name: string;
  read(): Promise<Uint8Array>;
}

/** What a target needs to set up one scenario. */
export interface ScenarioSetup {
  name: string;
  bundle: Uint8Array;
  secrets: Record<string, Record<string, string>>;
  /** Every channel code the manifest names, so the target can reach their twins. */
  channels: string[];
  /**
   * Channels of `channels` whose twin the runner holds but never logs in to: the manifest only
   * observes their health or runs, for example with a wrong secret (WP-314h, SPEC-Q-546).
   */
  observeOnly?: string[];
  /** `tenant.settings`, written into the fresh tenant before the bundle (WP-314g). */
  tenantSettings?: Record<string, unknown>;
  /** `channels.<code>` bindings and preparation, with tokens still in them (WP-314g). */
  bindings?: Record<string, ChannelBinding>;
  /**
   * Channels that channel faults name (WP-314n): those of a proxied type get a fault proxy, and
   * their `{twin.host}` and `{twin.port}` name it.
   */
  faultChannels?: string[];
  /** The scenario root, which secret files must stay out of (WP-608f deliverable 2). */
  root?: string;
}

/** One channel's binding and preparation (CR-037 section 5), files read from the scenario. */
export interface ChannelBinding {
  /** Values that replace the named keys of the channel's settings after the bundle. */
  settings?: Record<string, unknown>;
  prepare?: {
    folders: string[];
    files: { name: string; folder?: string | undefined; bytes: Uint8Array }[];
  };
}

/** The section 15 roles a scenario acts as (CR-037 section 9). */
export type Role = 'admin' | 'developer' | 'operator' | 'viewer';

/**
 * A GraphQL answer as the runner reads it: `data`, and the `extensions.code` of each top-level
 * error (REQ-API-004). Messages are dropped, so no value can reach a report.
 */
export interface GraphqlAnswer {
  data?: unknown;
  errors: string[];
}

/** One request the webhook twin received (CR-093 section 2). Kept in memory, never printed. */
export interface WebhookRequest {
  /** Header names lower-cased. */
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
  /** When the twin received it, milliseconds since the epoch. */
  receivedAt: number;
}

/**
 * The scenario's own paths on the partner-simulator's webhook receiver (WP-837): one per
 * subscription, by its position in the manifest's `webhooks`.
 */
export interface WebhookTwin {
  /** The URL subscription `index` is pointed at. Never printed. */
  url(index: number): string;
  /** What subscription `index`'s path received, oldest first. */
  received(index: number): Promise<WebhookRequest[]>;
  /** Forgets every request of the scenario's paths. */
  clear(): Promise<void>;
}

/** What a synchronous endpoint answered (REQ-API-015): its status and JSON body, never printed. */
export interface SyncAnswer {
  status: number;
  body: unknown;
}

/**
 * How to start the stdio MCP server (`apps/mcp`) against the scenario's API with one key
 * (CR-093 section 5, WP-837b). The environment is the whole environment of the process: the key
 * and the API URL only, never the runner's own.
 */
export interface McpLaunch {
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

/** One scenario's fresh tenant on a stack, with its twins. */
export interface Session {
  readonly tenantId: string;
  /** Codes of every outbound channel of the tenant whose twin the runner reads. */
  readonly outboundChannels: readonly string[];
  /**
   * Base URL of the scenario's own API instance, where its `http-in` drops and operator actions
   * go (CR-037 section 4); local target only.
   */
  readonly apiBase?: string;
  /** The tenant's slug: console screens live under `/t/<slug>` (WP-314m); local target only. */
  readonly tenantSlug?: string;
  /**
   * Aborted when the session closes or its target does (WP-608j): the runner's pauses and waits
   * end on it, and every read pending then fails with `SESSION_CLOSED`.
   */
  readonly signal?: AbortSignal;
  /** Drops an inbound file into the twin of an inbound channel. */
  drop(channel: string, name: string, bytes: Uint8Array): Promise<void>;
  /**
   * Drops as `drop` does, and returns the route's answer when the channel's twin is `http-in`
   * (undefined for other twins). `http` applies to `http-in` channels only (CR-037 section 8).
   * Absent on a target that cannot report answers yet.
   */
  dropAnswered?(
    channel: string,
    name: string,
    bytes: Uint8Array,
    http?: HttpDropOptions,
  ): Promise<DropAnswer | undefined>;
  /** The files the twin of an outbound channel holds now. */
  outbound(channel: string): Promise<OutboundFile[]>;
  /** The tenant's artifacts now; with `events`, each with its events (WP-314h). */
  artifacts(options?: { events?: boolean }): Promise<ArtifactView[]>;
  /** The tenant's runs now (WP-314h). Absent on a target that cannot read them. */
  runs?(): Promise<RunView[]>;
  /** The health of a channel of the tenant (WP-314h). Absent on a target that cannot read it. */
  channelHealth?(channel: string): Promise<ChannelHealthView>;
  /** The archive copies of a channel's files under the tenant's archive prefix (WP-314h). */
  archives?(channel: string): Promise<ArchiveCopy[]>;
  /**
   * The names of the files on an inbound channel's twin, in its own folder or in `folder` (with
   * the `{scenario}` token as the bindings have it) (WP-314h). Names and paths are never printed.
   */
  remote?(channel: string, folder?: string): Promise<string[]>;
  /**
   * Sends one GraphQL operation to the scenario's API as a member of its tenant with `role`, with
   * that role's API key (CR-037 section 9). Absent on a target that cannot act yet.
   */
  graphql?(role: Role, query: string, variables: Record<string, unknown>): Promise<GraphqlAnswer>;
  /**
   * Calls `POST /sync/{tenant}/<endpoint>` of the scenario's API with `role`'s key, `query` as the
   * query string and `body` as the raw body (REQ-API-015, CR-093 section 4). Absent on a target
   * that cannot call it.
   */
  sync?(
    role: Role,
    endpoint: 'validate' | 'translate',
    query: Readonly<Record<string, string>>,
    body: Uint8Array,
  ): Promise<SyncAnswer>;
  /** The webhook twin (CR-093 section 2); absent on a target without one. */
  readonly webhooks?: WebhookTwin;
  /**
   * How to start the stdio MCP server for this scenario's API with `apiKey` (CR-093 section 5).
   * Absent on a target that cannot run it.
   */
  mcpStdio?(apiKey: string): McpLaunch;
  /**
   * Starts or clears a fault (CR-037 section 11, WP-314n) in this scenario only. Absent on a target
   * without faults. Every fault ends when the session closes.
   */
  fault?(step: FaultStep): Promise<void>;
  /**
   * Moves the clock of this scenario's API and worker forward by `seconds` and sends the delayed
   * queue sends it reaches (CR-037 section 12, WP-314o). Absent on a target without clock control.
   */
  advanceClock?(seconds: number): Promise<void>;
  /**
   * Runs the 15-minute housekeeping pass now on this scenario's worker and waits for it (CR-037
   * section 12, WP-314o). Absent on a target without it.
   */
  housekeeping?(): Promise<void>;
  /**
   * Ends the scenario. On the `aws` target it closes the tenant down (WP-608f) and returns what
   * remained, counts and kinds only (Q-883).
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: a session without a clean-up returns nothing.
  close(): Promise<void | { cleanup: string[] }>;
}

/**
 * What a target can offer a scenario, read without opening anything (WP-608f deliverable 7): its
 * twin drivers by channel type (their `tokens` give the bundle's own values) and the values it
 * supplies per type.
 */
export interface TargetProfile {
  kind: 'local' | 'aws';
  twins: TwinDrivers;
  values: Readonly<Record<string, TwinValues>>;
  /** True when the target has a webhook twin for `webhooks` (CR-093 section 2, WP-837). */
  webhooks?: boolean;
  /**
   * True when the target deployment turns the hosted MCP server on, for `mcp` steps with
   * `transport: "http"` (CR-093 section 5). No target does yet (SPEC-Q-1105).
   */
  mcpHosted?: boolean;
  /** Observations this target cannot read with its config (`aws` without `archives`, WP-608g). */
  unreadable?: readonly ('runs' | 'channels' | 'archives')[];
}

/**
 * A stack the runner can run scenarios on (`local` or `aws`). `open` creates a fresh tenant,
 * applies the bundle through preview and apply, stores the secrets and makes the twins ready,
 * all before the first drop (section 17 config bundle, REQ-API-009).
 */
export interface Target {
  /** Which stack this is; `aws` cannot take tenant settings yet (CR-037 decision point 6). */
  readonly kind?: 'local' | 'aws';
  /** For the capability table (`capabilities.ts`); without it only features and steps count. */
  readonly profile?: TargetProfile;
  /** Replaces the run's secret values and keys in text about to be printed (WP-608f). */
  scrub?(text: string): string;
  open(setup: ScenarioSetup): Promise<Session>;
  close(): Promise<void>;
}

/** A setup failure whose message is safe for the report: no payload, values or secrets. */
export class SetupError extends Error {
  override readonly name = 'SetupError';
  /** What remained of the tenant's clean-up after the failed setup (WP-608f, Q-883). */
  cleanup?: string[];
}

/**
 * The clean-up remains a failed setup carries, whatever the error's type (WP-608f review): an
 * unexpected error keeps them too, so the report still lists what to finish by hand.
 */
export function cleanupOf(error: unknown): string[] | undefined {
  if (typeof error !== 'object' || error === null || !('cleanup' in error)) return undefined;
  const { cleanup } = error;
  return Array.isArray(cleanup) && cleanup.every((c) => typeof c === 'string')
    ? cleanup
    : undefined;
}
