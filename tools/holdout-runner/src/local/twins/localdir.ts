import { lstat, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { OutboundFile } from '../../target.ts';
import {
  guardDriver,
  notEmpty,
  relocated,
  type TwinChannel,
  type TwinDriver,
  tempNameOf,
  twinSettings,
  visibleFiles,
} from './driver.ts';

const settingsSchema = z.looseObject({ folder: z.string().min(1) });

const folderOf = (channel: TwinChannel): string =>
  resolve(twinSettings(channel, settingsSchema).folder);

/** Regular files in a twin folder, without the temp names of uploads in progress. */
async function files(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  return visibleFiles(entries.map((e) => ({ name: e.name, isFile: e.isFile() })));
}

/** The `localdir` twin: the channel's own folder (WP-314, unchanged by WP-314b). */
export function createLocaldirDriver(): TwinDriver {
  const driver: TwinDriver = {
    needsSecret: false,
    claimKey: folderOf,
    async prepare(channel) {
      const folder = folderOf(channel);
      await mkdir(folder, { recursive: true });
      if ((await files(folder)).length > 0) throw notEmpty(channel);
    },
    async drop(channel, _secrets, name, bytes) {
      const folder = folderOf(channel);
      // Written aside and renamed in, as a partner's upload lands (the watcher skips temp names).
      const temp = join(folder, tempNameOf(name));
      await writeFile(temp, bytes);
      await rename(temp, join(folder, name));
    },
    async list(channel): Promise<OutboundFile[]> {
      const folder = folderOf(channel);
      const names = await files(folder);
      return Promise.all(
        names.map(async (name) => ({ name, bytes: await readFile(join(folder, name)) })),
      );
    },
    async clean(channel) {
      const folder = folderOf(channel);
      for (const name of await files(folder).catch(() => [])) {
        await unlink(join(folder, name)).catch(() => {});
      }
    },
    async listFolder(channel, _secrets, folder) {
      // The product resolves `moveTo` against the channel's folder; so does the runner.
      const at = folder === undefined ? folderOf(channel) : resolve(folderOf(channel), folder);
      return files(at).catch((error: unknown) => {
        if ((error as { code?: unknown }).code === 'ENOENT') return [];
        throw error;
      });
    },
    folders: {
      at: (channel, folder) => relocated(channel, 'folder', folder),
      exists: (_channel, _secrets, folder) =>
        // lstat: a link at the path is there, even when it points nowhere.
        lstat(resolve(folder)).then(
          () => true,
          (error: unknown) => {
            if ((error as { code?: unknown }).code === 'ENOENT') return false;
            throw error;
          },
        ),
      async remove(_channel, _secrets, folder) {
        await rm(resolve(folder), { recursive: true, force: true });
      },
    },
    async close() {},
  };
  return guardDriver(driver);
}
