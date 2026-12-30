import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, open, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

// The file side of `spur grammar import-x12` (WP-824 AC3, Q-1082): the output files are all
// written or none is. Each goes to a temporary file in its own folder first; only when every
// temporary file is complete are they renamed into place, in the order given (code lists before
// the grammar). A failure removes the temporary files, the files this run created and the folders
// it made. A file that existed before is never removed; with --force it may already hold the new
// content when a later rename fails.

/** A file that cannot be read or written as asked: exit 2 without the usage text. */
export class FileError extends Error {}

/** The file system calls the writer makes; tests inject failing or recording ones. */
export interface FileOps {
  exists(path: string): Promise<boolean>;
  mkdir(path: string): Promise<void>;
  writeFile(path: string, text: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  removeDir(path: string): Promise<void>;
}

export const nodeFileOps: FileOps = {
  exists: (path) =>
    access(path).then(
      () => true,
      () => false,
    ),
  mkdir: async (path) => {
    await mkdir(path);
  },
  writeFile: (path, text) => writeFile(path, text, { flag: 'wx' }),
  rename,
  remove: (path) => rm(path, { force: true }),
  removeDir: rmdir,
};

export interface OutputFile {
  path: string;
  text: string;
}

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? 'error';

/** Removes `paths` one by one, ignoring failures: cleanup must not hide the first error. */
async function removeAll(paths: readonly string[], remove: (path: string) => Promise<void>) {
  for (const path of paths) await remove(path).catch(() => undefined);
}

/** Writes every file through a temporary file and a rename, or leaves no new file behind. */
export async function writeAll(files: readonly OutputFile[], ops: FileOps): Promise<void> {
  const createdDirs: string[] = [];
  const existed = new Map<string, boolean>();
  const temps = new Map<string, string>();
  const renamed: string[] = [];
  let failing = '';
  try {
    for (const file of files) {
      // Missing folders, outermost first, so each mkdir needs only its parent.
      const missing: string[] = [];
      for (let dir = dirname(file.path); !(await ops.exists(dir)); dir = dirname(dir)) {
        missing.unshift(dir);
        if (dirname(dir) === dir) break;
      }
      for (const dir of missing) {
        failing = dir;
        await ops.mkdir(dir);
        createdDirs.push(dir);
      }
      existed.set(file.path, await ops.exists(file.path));
    }
    for (const file of files) {
      const temp = `${file.path}.${randomBytes(6).toString('hex')}.partial`;
      failing = file.path;
      temps.set(file.path, temp);
      await ops.writeFile(temp, file.text);
    }
    for (const file of files) {
      failing = file.path;
      await ops.rename(temps.get(file.path) as string, file.path);
      temps.delete(file.path);
      renamed.push(file.path);
    }
  } catch (error) {
    await removeAll([...temps.values()], ops.remove);
    await removeAll(
      renamed.filter((path) => existed.get(path) === false),
      ops.remove,
    );
    await removeAll(createdDirs.reverse(), ops.removeDir);
    throw new FileError(`cannot write ${failing}: ${errorCode(error)}`);
  }
}

/**
 * Reads at most `max` bytes of a regular file through one handle, so the cap bounds memory even
 * when the file grows or its stat size is wrong (procfs). O_NONBLOCK keeps a FIFO from blocking
 * the open; it is then refused as not a regular file.
 */
export async function readCapped(path: string, max: number): Promise<Buffer> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    throw new FileError(`cannot read ${path}`);
  }
  try {
    if (!(await handle.stat()).isFile()) throw new FileError(`cannot read ${path}: not a file`);
    const buffer = Buffer.alloc(max + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > max) throw new FileError(`${path} is larger than ${max} bytes`);
    return buffer.subarray(0, length);
  } catch (error) {
    if (error instanceof FileError) throw error;
    throw new FileError(`cannot read ${path}`);
  } finally {
    await handle.close();
  }
}
