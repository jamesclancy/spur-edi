// Usage: node tools/repo-checks/src/cli/verify-shard.ts <codecs|scripts|tests|rest>
// Runs one CI shard of `pnpm verify` from the repository root.
import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import { git } from '../git.ts';
import { VERIFY_SHARDS, verifyShardCommands } from '../verify-shard.ts';
import { packagesWithScript } from '../workspace.ts';

const shard = z.enum(VERIFY_SHARDS).parse(process.argv[2]);
const root = git(['rev-parse', '--show-toplevel'], process.cwd()).trim();

for (const [command = '', ...args] of verifyShardCommands(
  shard,
  packagesWithScript(root, 'test'),
)) {
  const { status } = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (status !== 0) {
    process.exitCode = status ?? 1;
    break;
  }
}
