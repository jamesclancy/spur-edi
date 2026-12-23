import { CODEC_TEST_PACKAGES, SCRIPT_TEST_PACKAGES, type VerifyShard } from './verify-shard.ts';

/**
 * Which CI jobs a run needs. Pushes to main run everything. A pull request skips a job when
 * every turbo task behind it hashes the same at the PR head as at its base: turbo's task hash
 * covers the task's declared inputs, env, dependencies and the lockfile, so the base (which
 * passed on main) already ran that exact work.
 */
export interface CiPlan {
  /** Why the plan runs everything, or null when it skips by task hash. */
  runAll: string | null;
  /** Always includes `rest`, which runs lint, typecheck, build and the root gates. */
  verifyShards: VerifyShard[];
  e2e: boolean;
  osv: boolean;
  stack: boolean;
  /** Packages whose integration tests run. */
  integration: string[];
}

export interface CiPlanInput {
  event: string;
  /** Files the PR changes, relative to the repository root. */
  changedFiles: readonly string[];
  /** turbo task id to hash, at the PR head and at its base. */
  headHashes: Readonly<Record<string, string>>;
  baseHashes: Readonly<Record<string, string>>;
  packagesWithTests: readonly string[];
  packagesWithIntegrationTests: readonly string[];
}

/** The tasks hashed for the plan; together they cover every job the plan can skip. */
export const PLAN_TURBO_TASKS = ['typecheck', 'lint', 'build', 'test', 'test:contract', 'test:int'];

/**
 * Changes that run everything: files outside turbo's view (workflows, docker config the
 * integration and e2e runs read, root config other than Markdown) and the plan itself.
 */
export function runAllReason(changedFiles: readonly string[]): string | null {
  const planFiles = [
    'tools/repo-checks/src/ci-plan.ts',
    'tools/repo-checks/src/cli/ci-plan.ts',
    'tools/repo-checks/src/verify-shard.ts',
    'tools/repo-checks/src/cli/verify-shard.ts',
  ];
  for (const file of changedFiles) {
    if (file.startsWith('.github/')) return `${file} changed`;
    if (file.startsWith('docker/')) return `${file} changed`;
    if (!file.includes('/') && !file.endsWith('.md')) return `${file} changed`;
    if (planFiles.includes(file)) return `${file} changed`;
  }
  return null;
}

const STACK_PREFIXES = [
  'docker/',
  'tools/stack-health/',
  'pnpm-lock.yaml',
  '.github/workflows/ci.yml',
];
const OSV_FILES = [
  'pnpm-lock.yaml',
  'tools/repo-checks/osv-exceptions.json',
  'tools/repo-checks/src/osv-gate.ts',
  'tools/repo-checks/src/cli/osv-gate.ts',
];

export function planCi(input: CiPlanInput): CiPlan {
  const allShards: VerifyShard[] = ['codecs', 'scripts', 'tests', 'rest'];
  const stack =
    input.event !== 'pull_request' ||
    input.changedFiles.some((file) => STACK_PREFIXES.some((prefix) => file.startsWith(prefix)));
  const runAll =
    input.event === 'pull_request' ? runAllReason(input.changedFiles) : `${input.event} event`;
  if (runAll !== null) {
    return {
      runAll,
      verifyShards: allShards,
      e2e: true,
      osv: true,
      stack,
      integration: [...input.packagesWithIntegrationTests],
    };
  }

  // A task missing on either side (new, removed or renamed) counts as changed.
  const changed = (task: string): boolean =>
    input.headHashes[task] === undefined || input.headHashes[task] !== input.baseHashes[task];
  const anyTest = (names: readonly string[]): boolean => names.some((n) => changed(`${n}#test`));
  const codecs: readonly string[] = CODEC_TEST_PACKAGES;
  const scripts: readonly string[] = SCRIPT_TEST_PACKAGES;
  const others = input.packagesWithTests.filter((n) => !codecs.includes(n) && !scripts.includes(n));
  const contract = Object.keys(input.headHashes).filter((task) => task.endsWith('#test:contract'));

  const verifyShards: VerifyShard[] = [];
  if (anyTest(codecs)) verifyShards.push('codecs');
  if (anyTest(scripts)) verifyShards.push('scripts');
  if (anyTest(others) || contract.some(changed)) verifyShards.push('tests');
  verifyShards.push('rest');

  return {
    runAll: null,
    verifyShards,
    // The e2e suite builds the console and its workspace dependencies and runs apps/web/e2e,
    // which @spur/web#test hashes as package files.
    e2e: ['@spur/web#build', '@spur/web#test'].some(changed),
    osv: input.changedFiles.some((file) => OSV_FILES.includes(file)),
    stack,
    integration: input.packagesWithIntegrationTests.filter((n) => changed(`${n}#test:int`)),
  };
}
