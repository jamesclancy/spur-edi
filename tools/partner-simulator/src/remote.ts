import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** A partner's view of a remote file server: upload, list and download in folders. */
export interface RemoteFolder {
  /** Uploads bytes to `<dir>/<name>`, creating the folder; replaces an existing file. */
  put(dir: string, name: string, bytes: Uint8Array): Promise<void>;
  /** Plain file names in a folder; an absent folder lists as empty. */
  list(dir: string): Promise<string[]>;
  get(dir: string, name: string): Promise<Buffer>;
  close(): Promise<void>;
}

/** A RemoteFolder over a local folder (unit tests and the folder twins). */
export function localFolder(root: string): RemoteFolder {
  return {
    async put(dir, name, bytes) {
      const folder = join(root, dir);
      await mkdir(folder, { recursive: true });
      // Write beside the folder, then rename in: a reader never sees half a file.
      const staging = join(root, '.sim-staging');
      await mkdir(staging, { recursive: true });
      const temp = join(staging, `${randomUUID()}-${name}`);
      await writeFile(temp, bytes);
      await rename(temp, join(folder, name));
    },
    async list(dir) {
      try {
        const entries = await readdir(join(root, dir), { withFileTypes: true });
        return entries
          .filter((e) => e.isFile())
          .map((e) => e.name)
          .sort();
      } catch (error) {
        if ((error as { code?: unknown }).code === 'ENOENT') return [];
        throw error;
      }
    },
    get: (dir, name) => readFile(join(root, dir, name)),
    close: async () => undefined,
  };
}
