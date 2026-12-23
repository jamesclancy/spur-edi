import { constants, createReadStream, createWriteStream } from 'node:fs';
import { access, copyFile, mkdir, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { SpurError } from '@spur/domain';
import { ChannelFailure } from '../errors.ts';
import { isTempName, tempName } from '../filename.ts';
import { openSource, sendStep, throwIfStopped, tidyStep } from '../stop.ts';
import type {
  ChannelTestResult,
  InboundChannelAdapter,
  IncomingFile,
  OutboundChannelAdapter,
} from '../types.ts';
import {
  type LocaldirInboundSettings,
  type LocaldirOutboundSettings,
  localdirInboundSettingsSchema,
  localdirOutboundSettingsSchema,
} from './settings.ts';

export const LOCALDIR_CHANNEL_TYPE = 'localdir';

const OK: ChannelTestResult = { ok: true, latencyMs: null, errorCode: null, message: null };

/** File system calls the adapters make that tests observe. */
export interface LocaldirFs {
  rename(from: string, to: string): Promise<void>;
}

export interface LocaldirAdapterOptions {
  fs?: Partial<LocaldirFs>;
}

/**
 * Classifies a file system error: a missing folder is CHANNEL_UNREACHABLE (like a host that is
 * down, or a mount that is gone), refused permissions are CHANNEL_AUTH. Messages never carry the
 * path.
 */
export function toLocaldirFailure(error: unknown): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return new ChannelFailure('connect');
  if (code === 'EACCES' || code === 'EPERM') return new ChannelFailure('auth');
  return error;
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toLocaldirFailure(error);
  }
}

/** Checks that `folder` is a directory with the given access; CONFIG_INVALID for a file. */
async function checkFolder(folder: string, mode: number): Promise<void> {
  await guarded(async () => {
    const info = await stat(folder);
    if (!info.isDirectory()) {
      throw new SpurError('CONFIG_INVALID', 'The localdir folder is not a directory');
    }
    await access(folder, mode);
  });
}

/** One regular file of the folder as an IncomingFile, or undefined when it is gone or not a file. */
export async function localFile(folder: string, name: string): Promise<IncomingFile | undefined> {
  const path = join(folder, name);
  try {
    const info = await stat(path);
    if (!info.isFile()) return undefined;
    return {
      remoteId: path,
      name,
      size: info.size,
      modifiedAt: info.mtime,
      open: async () => createReadStream(path),
    };
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return undefined;
    throw toLocaldirFailure(error);
  }
}

/** Names of the folder's candidate files: not hidden temporary uploads, sorted. */
export async function listCandidates(folder: string): Promise<string[]> {
  const entries = await guarded(() => readdir(folder, { withFileTypes: true }));
  return entries
    .filter((e) => e.isFile() && !isTempName(e.name))
    .map((e) => e.name)
    .sort();
}

async function moveFile(from: string, to: string, doRename: LocaldirFs['rename']): Promise<void> {
  try {
    await doRename(from, to);
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'EXDEV') throw error;
    await copyFile(from, to);
    await unlink(from);
  }
}

/** Runs the post-action on a received local file (REQ-CH-002). */
export async function localPostAction(
  file: IncomingFile,
  s: LocaldirInboundSettings,
  fs: LocaldirFs,
): Promise<void> {
  await guarded(async () => {
    if (s.postAction === 'delete') await unlink(file.remoteId);
    else if (s.postAction === 'move' && s.moveTo !== undefined) {
      const target = resolve(s.folder, s.moveTo);
      await mkdir(target, { recursive: true });
      await moveFile(file.remoteId, join(target, file.name), fs.rename);
    }
  });
}

const defaultFs = (options: LocaldirAdapterOptions): LocaldirFs => ({
  rename: options.fs?.rename ?? rename,
});

/** Inbound `localdir`: lists the folder for polls; `watchLocaldir` covers the event path. */
export function createLocaldirInboundAdapter(
  options: LocaldirAdapterOptions = {},
): InboundChannelAdapter<LocaldirInboundSettings> {
  const fs = defaultFs(options);
  return {
    type: LOCALDIR_CHANNEL_TYPE,
    settings: localdirInboundSettingsSchema,
    secretFields: [],
    async *poll(_ctx, s) {
      for (const name of await listCandidates(s.folder)) {
        const file = await localFile(s.folder, name);
        if (file !== undefined) yield file;
      }
    },
    afterStore: (file, s) => localPostAction(file, s, fs),
    async test(s) {
      const write = s.postAction === 'leave' ? 0 : constants.W_OK;
      await checkFolder(s.folder, constants.R_OK | write);
      return { ...OK };
    },
  };
}

/** Outbound `localdir`: writes a temporary name in the same folder, then renames. */
export function createLocaldirOutboundAdapter(
  options: LocaldirAdapterOptions = {},
): OutboundChannelAdapter<LocaldirOutboundSettings> {
  const fs = defaultFs(options);
  return {
    type: LOCALDIR_CHANNEL_TYPE,
    settings: localdirOutboundSettingsSchema,
    secretFields: [],
    supportsRename: true,
    async send(ctx, file, s) {
      const { signal } = ctx;
      throwIfStopped(signal);
      const startedAt = ctx.clock.now();
      if (basename(file.filename) !== file.filename || file.filename.startsWith('.')) {
        throw new SpurError('CONFIG_INVALID', 'Outbound filename must be a plain file name');
      }
      const finalPath = join(s.folder, file.filename);
      const receipt = { remoteName: file.filename, remoteId: finalPath, startedAt };
      // REQ-ENG-006: on a repeat, a file of the same size means the earlier send landed.
      if (file.mayHaveSent === true) {
        const existing = await sendStep(signal, () => localFile(s.folder, file.filename));
        if (existing?.size === file.size) {
          return { ...receipt, bytes: 0, completedAt: ctx.clock.now(), alreadyPresent: true };
        }
      }
      const temporary = join(s.folder, tempName(file.filename));
      await guarded(async () => {
        try {
          const source = await openSource(signal, file);
          await sendStep(signal, () => pipeline(source, createWriteStream(temporary), { signal }));
          await sendStep(signal, () => fs.rename(temporary, finalPath));
        } catch (error) {
          // Inbound skips temporary names, but do not leave one behind.
          await tidyStep(signal, () => rm(temporary, { force: true }).catch(() => undefined));
          throw error;
        }
      });
      return { ...receipt, bytes: file.size, completedAt: ctx.clock.now() };
    },
    async test(s) {
      await checkFolder(s.folder, constants.W_OK);
      return { ...OK };
    },
  };
}
