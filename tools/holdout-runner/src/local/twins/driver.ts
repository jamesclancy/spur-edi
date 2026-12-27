import { isTempName } from '@spur/channels';
import type { z } from 'zod';
import type { TwinTokens } from '../../bindings.ts';
import {
  type DropAnswer,
  type HttpDropOptions,
  type OutboundFile,
  SetupError,
} from '../../target.ts';

export type { TwinTokens } from '../../bindings.ts';

/** A channel of the scenario's tenant as the API returns it (`channels { ... settings }`). */
export interface TwinChannel {
  id: string;
  code: string;
  direction: 'in' | 'out';
  type: string;
  settings: Record<string, unknown>;
}

/** The manifest's secret of one channel (`password`, or `privateKey` with `passphrase`). */
export type TwinSecrets = Readonly<Record<string, string>>;

/**
 * What the local target does with the twin of one channel type (WP-314b). The location is the
 * channel's folder or remote path: the inbound path of an inbound channel, the outbound path of an
 * outbound one. Every failure is a `SetupError` whose message names the channel code and type
 * only: never a host, a path, a secret or a file's bytes (section 17 reporting rule).
 */
export interface TwinDriver {
  /** True when the twin cannot be reached without the manifest's secret for the channel. */
  readonly needsSecret: boolean;
  /**
   * The location a scenario must hold alone, for example `sftp://host:22/upload/in`. `secrets` is
   * the manifest's secret for the channel, for twins whose location is the account (WP-314e).
   */
  claimKey(channel: TwinChannel, secrets?: TwinSecrets): string;
  /** Connects and checks that the location exists (creating it if missing) and holds no files. */
  prepare(channel: TwinChannel, secrets: TwinSecrets): Promise<void>;
  /**
   * Uploads to a temporary name in the location and renames, as a partner's upload lands.
   * SPEC-Q-336 point 1: a drop triggers no poll; a pull channel receives on its bundle schedule.
   */
  drop(channel: TwinChannel, secrets: TwinSecrets, name: string, bytes: Uint8Array): Promise<void>;
  /**
   * An `http-in` drop that returns the route's answer whatever its status, with the step's
   * `http` options (CR-037 section 8). Only the `http-in` twin has it.
   */
  send?(
    channel: TwinChannel,
    secrets: TwinSecrets,
    name: string,
    bytes: Uint8Array,
    http: HttpDropOptions,
  ): Promise<DropAnswer>;
  /** The files in the location, top level only, never under a temporary name (REQ-ENG-006). */
  list(channel: TwinChannel, secrets: TwinSecrets): Promise<OutboundFile[]>;
  /** Removes the files the scenario left in the location, top level only. */
  clean(channel: TwinChannel, secrets: TwinSecrets): Promise<void>;
  /** Closes whatever connections the driver holds. Never throws. */
  close(): Promise<void>;
  /**
   * The names of the files in the channel's location, or in `folder` when given, top level only,
   * never under a temporary name (WP-314h `expect.remote`). `folder` is read as the channel's own
   * `moveTo` would be. A folder that does not exist holds no files. Absent on types without
   * folders.
   */
  listFolder?(channel: TwinChannel, secrets: TwinSecrets, folder?: string): Promise<string[]>;
  /**
   * Prepared folders (CR-037 section 5, WP-314g), for twins that have folders. A type without
   * them cannot take `prepare.folders`.
   */
  readonly folders?: TwinFolders;
  /** The `{twin.*}` token values of a channel (CR-037 section 5), from its bundle settings. */
  tokens?(channel: TwinChannel): TwinTokens;
  /** `status` channel faults (CR-037 section 11, WP-314n), for twins that answer HTTP. */
  readonly statusFault?: StatusFault;
  /**
   * Makes what the scenario's channels of this type need before their bindings are applied,
   * given the channels of the type the manifest names (WP-608h: the `as2` agreement whose id is
   * `{twin.agreementId}`). A failure is a `SetupError` naming the channel only.
   */
  setup?(channels: readonly TwinChannel[]): Promise<void>;
  /**
   * Removes what `setup` made, when the scenario ends on pass, fail or interrupt, or its setup
   * fails (the WP-608f clean-up). Never throws; returns what remained, counts and kinds only
   * (Q-883). Calling it again returns the first answer.
   */
  release?(): Promise<string[]>;
}

/** How a twin that answers HTTP serves a `status` fault on one channel's path (WP-408c). */
export interface StatusFault {
  /** Answers `status` to the next `times` requests (all of them when absent), then recovers. */
  set(channel: TwinChannel, status: number, times?: number): Promise<void>;
  /** Ends the channel's fault at once; none is fine. */
  clear(channel: TwinChannel): Promise<void>;
}

/** What a twin with folders does with a scenario's prepared folders (WP-314g). */
export interface TwinFolders {
  /**
   * The channel with its location moved to `folder`, so `claimKey`, `prepare` (which creates the
   * folder) and `drop` (which places a file) work on the folder.
   */
  at(channel: TwinChannel, folder: string): TwinChannel;
  /** Whether the folder is there already: the runner then refuses it and never removes it. */
  exists(channel: TwinChannel, secrets: TwinSecrets, folder: string): Promise<boolean>;
  /**
   * Removes the folder and everything in it; a folder that is gone already is fine. Called only
   * for folders the runner made in this session.
   */
  remove(channel: TwinChannel, secrets: TwinSecrets, folder: string): Promise<void>;
}

/** The channel with the settings key of its location set to `folder`. */
export const relocated = (channel: TwinChannel, key: string, folder: string): TwinChannel => ({
  ...channel,
  settings: { ...channel.settings, [key]: folder },
});

/** What a driver knows of its session (WP-314e, WP-314d). */
export interface TwinDriverContext {
  /** The CR-037 `{scenario}` token of the session (`scenarioToken`). */
  scenario: string;
  /** The scenario's tenant (WP-314d: the `http-in` route is per tenant). */
  tenantId?: string | undefined;
  /** Base URL of the scenario's own API instance, where `http-in` drops go (CR-037 section 4). */
  apiBase?: string | undefined;
  /**
   * Aborted when the target closes (Ctrl-C): a driver waiting in `setup` for something another
   * scenario holds gives up, so the close never waits on itself (WP-608h review of #383).
   */
  signal?: AbortSignal | undefined;
}

/** Makes the driver of one type for one session. */
export type TwinDriverFactory = (context?: TwinDriverContext) => TwinDriver;

/** Driver factories by channel type. */
export type TwinDrivers = Readonly<Record<string, TwinDriverFactory>>;

/** The failure of a twin step, safe for the report. */
export const twinError = (channel: Pick<TwinChannel, 'code'>, what: string): SetupError =>
  new SetupError(`channel ${channel.code}: ${what}`);

/** A non-empty location at the start of a scenario (Q-287 point 2). */
export const notEmpty = (channel: Pick<TwinChannel, 'code'>): SetupError =>
  twinError(channel, 'the twin location is not empty');

/** Parses a channel's settings for its driver; invalid settings name the type only. */
export function twinSettings<T>(channel: TwinChannel, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(channel.settings);
  if (!parsed.success) throw twinError(channel, `the ${channel.type} twin settings are invalid`);
  return parsed.data;
}

/** The location of a channel: its inbound path when inbound, else its outbound path. */
export const locationOf = (
  channel: TwinChannel,
  settings: { inboundPath?: string | undefined; outboundPath?: string | undefined },
): string => {
  const path = channel.direction === 'in' ? settings.inboundPath : settings.outboundPath;
  if (path === undefined) {
    throw twinError(channel, `the ${channel.type} twin settings are invalid`);
  }
  return path;
};

/** The names of a listing a scenario reads or cleans: regular files without temporary names. */
export const visibleFiles = (entries: readonly { name: string; isFile: boolean }[]): string[] =>
  entries
    .filter((e) => e.isFile && !isTempName(e.name))
    .map((e) => e.name)
    .sort();

/** The temporary name an upload goes to before its rename (the watchers and polls skip it). */
export const tempNameOf = (name: string): string => `.${name}.spur-tmp`;

/** Joins a remote folder and a name with one `/`. */
export const remoteJoin = (folder: string, name: string): string =>
  folder.endsWith('/') ? `${folder}${name}` : `${folder}/${name}`;

/**
 * A remote location in one comparable form: `<scheme>://<host>:<port>/<path>`. A relative path is
 * relative to the account's home, so it is qualified with the user name.
 */
export function remoteClaimKey(
  scheme: string,
  host: string,
  port: number,
  username: string,
  path: string,
): string {
  const segments: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') segments.pop();
    else segments.push(part);
  }
  const base = path.startsWith('/') ? '' : `~${username}/`;
  return `${scheme}://${host.toLowerCase()}:${port}/${base}${segments.join('/')}`;
}

/** Runs tasks one after another: an FTP control connection carries one command at a time. */
export function serial(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = tail.then(task, task);
    tail = run.catch(() => {});
    return run;
  };
}
