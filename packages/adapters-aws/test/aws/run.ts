import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Q-690: `pnpm --filter @spur/adapters-aws test:aws` runs every AWS adapter's port contract suite
// against real resources in a test account, for a human with credentials (a G6 checklist step).
// No CI workflow runs it. Without SPUR_AWS_TEST_ACCOUNT it skips and exits 0.

if (!process.env.SPUR_AWS_TEST_ACCOUNT) {
  console.log(
    'test:aws skipped: SPUR_AWS_TEST_ACCOUNT is not set. Set it and the SPUR_AWS_TEST_* ' +
      'variables in packages/adapters-aws/README.md to run the contract suites against AWS (Q-690).',
  );
  process.exit(0);
}

const packageDir = fileURLToPath(new URL('../..', import.meta.url));
const vitest = fileURLToPath(new URL('../../node_modules/.bin/vitest', import.meta.url));
const result = spawnSync(vitest, ['run', '--config', 'vitest.aws.config.ts'], {
  cwd: packageDir,
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
