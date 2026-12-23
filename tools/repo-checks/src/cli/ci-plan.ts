// Usage: EVENT=<github event> BASE_SHA=<pr base sha> node tools/repo-checks/src/cli/ci-plan.ts
// Decides which CI jobs a run needs (see ../ci-plan.ts) and writes them to $GITHUB_OUTPUT.
// On pull requests it hashes the turbo tasks at HEAD and at BASE_SHA; anything that goes
// wrong while doing so makes the plan run everything.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { type CiPlan, PLAN_TURBO_TASKS, planCi } from '../ci-plan.ts';
import { git } from '../git.ts';
import { VERIFY_SHARDS } from '../verify-shard.ts';
import { packagesWithScript } from '../workspace.ts';

const env = z
  .object({
    EVENT: z.string().min(1),
    BASE_SHA: z.string().optional(),
    GITHUB_OUTPUT: z.string().optional(),
  })
  .parse(process.env);
const root = git(['rev-parse', '--show-toplevel'], process.cwd()).trim();

const dryRunSchema = z.looseObject({
  tasks: z.array(z.looseObject({ taskId: z.string(), hash: z.string() })),
});

function taskHashes(cwd: string): Record<string, string> {
  const out = execFileSync(
    'pnpm',
    ['exec', 'turbo', '--cwd', cwd, 'run', ...PLAN_TURBO_TASKS, '--dry=json'],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  const { tasks } = dryRunSchema.parse(JSON.parse(out));
  return Object.fromEntries(tasks.map((task) => [task.taskId, task.hash]));
}

function prInput(baseSha: string): Omit<Parameters<typeof planCi>[0], 'event'> {
  const changedFiles = git(['diff', '--name-only', '-z', baseSha, 'HEAD'], root)
    .split('\0')
    .filter((path) => path !== '');
  const base = mkdtempSync(join(tmpdir(), 'ci-plan-base-'));
  try {
    git(['worktree', 'add', '--detach', base, baseSha], root);
    return {
      changedFiles,
      headHashes: taskHashes(root),
      baseHashes: taskHashes(base),
      packagesWithTests: packagesWithScript(root, 'test'),
      packagesWithIntegrationTests: packagesWithScript(root, 'test:int'),
    };
  } finally {
    git(['worktree', 'remove', '--force', base], root);
    rmSync(base, { recursive: true, force: true });
  }
}

function runAll(reason: string): CiPlan {
  return {
    runAll: reason,
    verifyShards: [...VERIFY_SHARDS],
    e2e: true,
    osv: true,
    stack: true,
    integration: packagesWithScript(root, 'test:int'),
  };
}

let plan: CiPlan;
if (env.EVENT !== 'pull_request') {
  plan = planCi({
    event: env.EVENT,
    changedFiles: [],
    headHashes: {},
    baseHashes: {},
    packagesWithTests: packagesWithScript(root, 'test'),
    packagesWithIntegrationTests: packagesWithScript(root, 'test:int'),
  });
} else if (!env.BASE_SHA) {
  plan = runAll('no base commit');
} else {
  try {
    plan = planCi({ event: env.EVENT, ...prInput(env.BASE_SHA) });
  } catch (error) {
    plan = runAll(`planning failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const outputs = {
  verify_shards: JSON.stringify(plan.verifyShards),
  e2e: String(plan.e2e),
  osv: String(plan.osv),
  stack: String(plan.stack),
  packages: JSON.stringify(plan.integration),
};
console.log(plan.runAll ? `Running everything: ${plan.runAll}.` : 'Skipping by task hash.');
for (const [key, value] of Object.entries(outputs)) console.log(`${key}=${value}`);
if (env.GITHUB_OUTPUT) {
  appendFileSync(
    env.GITHUB_OUTPUT,
    Object.entries(outputs)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(''),
  );
}
