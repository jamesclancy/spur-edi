import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { git, isFixturePath } from './git.ts';

const packageSchema = z.looseObject({
  name: z.string().optional(),
  scripts: z.record(z.string(), z.string()).optional(),
});

/** Sorted names of the workspace packages that define `script`, skipping the root package. */
export function packagesWithScript(root: string, script: string): string[] {
  return (
    git(['ls-files', '-z', '*package.json'], root)
      .split('\0')
      // The root package runs every package through turbo; skip it.
      .filter((path) => path !== '' && path !== 'package.json' && !isFixturePath(path))
      .map((path) => packageSchema.parse(JSON.parse(readFileSync(join(root, path), 'utf8'))))
      .flatMap((pkg) => (pkg.name && pkg.scripts?.[script] ? [pkg.name] : []))
      .sort()
  );
}
