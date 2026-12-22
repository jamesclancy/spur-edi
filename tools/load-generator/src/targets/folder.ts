import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LoadTarget } from './types.ts';

/**
 * The folder twin (`localdir`): each file is written to a hidden staging folder and renamed in,
 * so the watcher never sees half a file.
 */
export async function folderTarget(folder: string): Promise<LoadTarget> {
  const staging = join(folder, '.spur-load-staging');
  await mkdir(staging, { recursive: true });
  return {
    async send(name, bytes) {
      const temp = join(staging, `${randomUUID()}-${name}`);
      await writeFile(temp, bytes);
      await rename(temp, join(folder, name));
    },
    close: async () => undefined,
  };
}
