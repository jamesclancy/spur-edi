import { z } from 'zod';

/**
 * REQ-CON-010: `pnpm verify` runs typecheck, lint, unit tests, contract checks
 * and the license gate. These checks read the root package.json, turbo.json and
 * the CI workflow so that dropping any stage fails `pnpm repo:check` and the
 * repo-checks unit tests.
 */

export const REQUIRED_ROOT_SCRIPTS = [
  'verify',
  'typecheck',
  'lint',
  'format',
  'test',
  'test:contract',
  'license:check',
  'repo:check',
  'verify:shard',
] as const;

/** Turborepo tasks that `pnpm verify` must run across the workspace. */
export const VERIFY_TURBO_TASKS = ['typecheck', 'lint', 'test', 'test:contract', 'build'] as const;

/** Root-level scripts that `pnpm verify` must chain after the Turborepo run. */
export const VERIFY_ROOT_SCRIPTS = ['license:check', 'repo:check'] as const;

const rootPackageSchema = z.looseObject({ scripts: z.record(z.string(), z.string()) });
const turboSchema = z.looseObject({ tasks: z.record(z.string(), z.unknown()) });

const words = (command: string): string[] => command.split(/\s+/).filter((w) => w !== '');

/** Task names passed to the first `turbo run` in a command, up to the next shell operator. */
function turboRunTasks(command: string): string[] {
  const tokens = words(command);
  const start = tokens.findIndex((t, i) => t === 'turbo' && tokens[i + 1] === 'run');
  if (start === -1) return [];
  const tasks: string[] = [];
  for (const token of tokens.slice(start + 2)) {
    if (['&&', '||', ';', '|'].includes(token)) break;
    if (!token.startsWith('-')) tasks.push(token);
  }
  return tasks;
}

export function checkVerifyPipeline(rootPackageJson: unknown, turboJson: unknown): string[] {
  const pkg = rootPackageSchema.safeParse(rootPackageJson);
  const turbo = turboSchema.safeParse(turboJson);
  if (!pkg.success) return ['package.json: missing "scripts"'];
  if (!turbo.success) return ['turbo.json: missing "tasks"'];
  const { scripts } = pkg.data;
  const { tasks } = turbo.data;
  const problems: string[] = [];

  for (const name of REQUIRED_ROOT_SCRIPTS) {
    if (!scripts[name]) problems.push(`package.json: missing root script "${name}"`);
  }

  const verify = scripts.verify ?? '';
  const ran = turboRunTasks(verify);
  for (const task of VERIFY_TURBO_TASKS) {
    if (!ran.includes(task)) problems.push(`verify: "turbo run" does not run "${task}"`);
  }
  for (const script of VERIFY_ROOT_SCRIPTS) {
    if (!words(verify).includes(script)) problems.push(`verify: does not run "${script}"`);
  }

  for (const task of ['typecheck', 'test', 'test:contract', 'build']) {
    if (!(task in tasks)) problems.push(`turbo.json: missing task "${task}"`);
  }
  // Lint is one Biome run over the whole repository, registered as a root task.
  if (!('//#lint' in tasks)) problems.push('turbo.json: missing root task "//#lint"');
  if (!/^biome (check|lint)\b/.test(scripts.lint ?? '')) {
    problems.push('package.json: root "lint" script must run Biome over the repository');
  }
  if (!/^turbo run typecheck\b/.test(scripts.typecheck ?? '')) {
    problems.push('package.json: root "typecheck" script must run "turbo run typecheck"');
  }
  if (!/^turbo run test\b(?!:)/.test(scripts.test ?? '')) {
    problems.push('package.json: root "test" script must run "turbo run test"');
  }
  if (!/^turbo run test:contract\b/.test(scripts['test:contract'] ?? '')) {
    problems.push('package.json: root "test:contract" script must run "turbo run test:contract"');
  }
  return problems;
}

/** Section 17 gates 1, 6 and 7 as wired in .github/workflows/ci.yml. */
const CI_REQUIREMENTS: readonly (readonly [RegExp, string])[] = [
  [/^\s{2}pull_request:/m, 'runs on pull_request'],
  [/--frozen-lockfile/, 'installs with --frozen-lockfile'],
  [
    /shard: \$\{\{ fromJSON\(needs\.plan\.outputs\.verify_shards\) \}\}/,
    'runs the verify shards the plan picks',
  ],
  [/run: node tools\/repo-checks\/src\/cli\/ci-plan\.ts/, 'runs the CI plan'],
  [/run: pnpm run verify:shard /, 'runs pnpm run verify:shard'],
  [/uses: google\/osv-scanner-action\//, 'runs osv-scanner (google/osv-scanner-action)'],
  [/osv-gate\.ts/, 'applies the osv severity gate'],
  [/pnpm exec commitlint --from/, 'runs commitlint over the PR commits'],
  [/PR_TITLE[\s\S]*pnpm exec commitlint/, 'runs commitlint over the PR title'],
  [/attribution-check\.ts/, 'runs the attribution check'],
];

export function checkCiWorkflow(workflow: string): string[] {
  return CI_REQUIREMENTS.filter(([pattern]) => !pattern.test(workflow)).map(
    ([, label]) => `ci.yml: workflow no longer ${label}`,
  );
}
