// Usage: node tools/repo-checks/src/cli/verify-shard.ts <codecs|scripts|heavy|heavy2|tests|rest>
// Runs one CI shard of `pnpm verify` from the repository root.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { git, isFixturePath } from '../git.ts';
import { VERIFY_SHARDS, verifyShardCommands } from '../verify-shard.ts';

const packageSchema = z.looseObject({
  name: z.string().optional(),
  scripts: z.record(z.string(), z.string()).optional(),
});

const shard = z.enum(VERIFY_SHARDS).parse(process.argv[2]);
const root = git(['rev-parse', '--show-toplevel'], process.cwd()).trim();
const packagesWithTests = git(['ls-files', '-z', '*package.json'], root)
  .split('\0')
  // The root "test" script runs every package through turbo; skip it.
  .filter((path) => path !== '' && path !== 'package.json' && !isFixturePath(path))
  .map((path) => packageSchema.parse(JSON.parse(readFileSync(join(root, path), 'utf8'))))
  .flatMap((pkg) => (pkg.name && pkg.scripts?.test ? [pkg.name] : []))
  .sort();

for (const [command = '', ...args] of verifyShardCommands(shard, packagesWithTests)) {
  const { status } = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (status !== 0) {
    process.exitCode = status ?? 1;
    break;
  }
}
