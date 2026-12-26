// Usage: pnpm --filter @spur/web build:aws
// The OpenNext AWS build (WP-603, Q-695): runs `open-next build` offline and checks that
// `.open-next/` holds what the CDK construct deploys. OpenNext writes scratch folders under the
// system temp directory and leaves some behind, so it runs with a private TMPDIR that is removed
// afterwards.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openNextOutputProblems } from './open-next-output.ts';

const appDir = fileURLToPath(new URL('..', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'spur-open-next-'));
let status: number;
try {
  const run = spawnSync('pnpm', ['exec', 'open-next', 'build'], {
    cwd: appDir,
    stdio: 'inherit',
    env: { ...process.env, TMPDIR: scratch, NEXT_TELEMETRY_DISABLED: '1' },
  });
  status = run.status ?? 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (status !== 0) {
  process.exitCode = status;
} else {
  const problems = openNextOutputProblems(join(appDir, '.open-next'));
  if (problems.length > 0) {
    process.stderr.write(`OpenNext output is incomplete:\n  ${problems.join('\n  ')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write('OpenNext output checked: .open-next/ is ready for the CDK construct\n');
  }
}
