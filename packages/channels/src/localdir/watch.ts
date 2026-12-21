import { watch as fsWatch } from 'node:fs';
import { rename } from 'node:fs/promises';
import { newId, SpurError } from '@spur/domain';
import type { Clock, CompiledChannel } from '@spur/ports';
import { createNameFilter } from '../common-settings.ts';
import { toChannelError } from '../errors.ts';
import { isTempName } from '../filename.ts';
import type { ReceiveSink } from '../sink.ts';
import type { ChannelLogger } from '../types.ts';
import {
  type LocaldirAdapterOptions,
  listCandidates,
  localFile,
  localPostAction,
  toLocaldirFailure,
} from './adapter.ts';
import { type LocaldirInboundSettings, localdirInboundSettingsSchema } from './settings.ts';

// Section 8 run mode "Event" for `localdir` (section 11: folder watch): a file written into the
// folder is received once it stops growing, through the same sink and post-action as a poll.
// `fs.watch` can miss events (network and container mounts), so a periodic rescan backs it up.

export const DEFAULT_WATCH_STABLE_MS = 1_000;
export const DEFAULT_WATCH_RESCAN_MS = 30_000;

/** Starts watching `folder`; `onChange` gets a file name, or undefined when the name is unknown. */
export type FolderWatchFn = (
  folder: string,
  onChange: (name: string | undefined) => void,
  onError: (error: unknown) => void,
) => { close(): void };

export interface LocaldirWatchDeps extends LocaldirAdapterOptions {
  tenantId: string;
  /** An inbound `localdir` channel; its settings are validated here. */
  channel: CompiledChannel;
  sink: ReceiveSink;
  clock: Clock;
  logger: ChannelLogger;
  /** Run id of each received file; defaults to a new UUIDv7 per file. */
  newRunId?: () => string;
  /** A file is received once two looks this far apart see the same size and modified time. */
  stableMs?: number;
  /** Interval of the full rescan that catches missed watch events. */
  rescanMs?: number;
  /** Defaults to `node:fs` watch. */
  watch?: FolderWatchFn;
}

export interface LocaldirWatcher {
  /** Lists the folder and checks every candidate file; also runs on start and every rescanMs. */
  rescan(): Promise<void>;
  close(): void;
}

const nodeWatch: FolderWatchFn = (folder, onChange, onError) => {
  const watcher = fsWatch(folder, { persistent: false }, (_event, name) =>
    onChange(typeof name === 'string' ? name : undefined),
  );
  watcher.on('error', onError);
  return watcher;
};

interface Look {
  size: number;
  mtimeMs: number;
}

const sameLook = (a: Look | undefined, b: Look): boolean =>
  a !== undefined && a.size === b.size && a.mtimeMs === b.mtimeMs;

/** Watches an inbound `localdir` folder and receives each settled file once. */
export function watchLocaldir(deps: LocaldirWatchDeps): LocaldirWatcher {
  const parsed = localdirInboundSettingsSchema.safeParse(deps.channel.settings);
  if (deps.channel.type !== 'localdir' || deps.channel.direction !== 'in' || !parsed.success) {
    throw new SpurError('CONFIG_INVALID', 'Not a valid inbound localdir channel', {
      details: { channelId: deps.channel.id },
    });
  }
  const settings: LocaldirInboundSettings = parsed.data;
  const stableMs = deps.stableMs ?? DEFAULT_WATCH_STABLE_MS;
  const accept = createNameFilter(settings.include);
  const fs = { rename: deps.fs?.rename ?? rename };
  const log = { tenantId: deps.tenantId, channelId: deps.channel.id };

  const looks = new Map<string, Look>();
  const handled = new Map<string, Look>();
  const timers = new Map<string, NodeJS.Timeout>();
  const busy = new Set<string>();
  let closed = false;

  const fail = (event: string, error: unknown): void => {
    deps.logger.warn(event, { ...log, errorCode: toChannelError(toLocaldirFailure(error)).code });
  };

  const schedule = (name: string): void => {
    if (closed || timers.has(name) || busy.has(name) || isTempName(name) || !accept(name)) return;
    timers.set(
      name,
      setTimeout(() => {
        timers.delete(name);
        check(name).catch((error: unknown) => fail('channel.watch.failed', error));
      }, stableMs),
    );
  };

  async function check(name: string): Promise<void> {
    if (closed) return;
    const file = await localFile(settings.folder, name);
    if (file === undefined) {
      looks.delete(name);
      handled.delete(name);
      return;
    }
    const look: Look = { size: file.size ?? 0, mtimeMs: file.modifiedAt?.getTime() ?? 0 };
    if (sameLook(handled.get(name), look)) return;
    const previous = looks.get(name);
    looks.set(name, look);
    if (!sameLook(previous, look)) {
      schedule(name);
      return;
    }
    looks.delete(name);
    busy.add(name);
    try {
      await deps.sink.receive(deps.tenantId, deps.channel, file, {
        runId: deps.newRunId?.() ?? newId(deps.clock),
      });
      handled.set(name, look);
      await localPostAction(file, settings, fs);
    } catch (error) {
      fail('channel.watch.receive_failed', error);
    } finally {
      busy.delete(name);
    }
  }

  async function rescan(): Promise<void> {
    if (closed) return;
    for (const name of await listCandidates(settings.folder)) schedule(name);
  }

  let watcher: { close(): void } = { close() {} };
  try {
    watcher = (deps.watch ?? nodeWatch)(
      settings.folder,
      (name) => {
        if (name !== undefined) schedule(name);
        else rescan().catch((error: unknown) => fail('channel.watch.failed', error));
      },
      (error) => fail('channel.watch.failed', error),
    );
  } catch (error) {
    // A folder that cannot be watched (yet) is still rescanned.
    fail('channel.watch.failed', error);
  }
  const interval = setInterval(() => {
    rescan().catch((error: unknown) => fail('channel.watch.failed', error));
  }, deps.rescanMs ?? DEFAULT_WATCH_RESCAN_MS);
  rescan().catch((error: unknown) => fail('channel.watch.failed', error));

  return {
    rescan,
    close() {
      closed = true;
      clearInterval(interval);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      watcher.close();
    },
  };
}
