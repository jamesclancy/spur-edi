import { VERIFY_ROOT_SCRIPTS, VERIFY_TURBO_TASKS } from './pipeline.ts';

/**
 * CI runs `pnpm verify` as four shards on separate runners, to keep the slowest one short.
 * These packages' tests are CPU-bound and slow each other and everything else down when
 * they share a runner.
 */
export const CODEC_TEST_PACKAGES = ['@spur/codec-bench', '@spur/edi-core'] as const;

/** The sandbox tests: long, CPU-bound, and checked against CPU-time limits. */
export const SCRIPT_TEST_PACKAGES = ['@spur/script-runtime', '@spur/script-bench'] as const;

/**
 * codecs and scripts run their packages' unit tests; tests runs every other unit test and
 * the contract checks; rest runs typecheck, lint, build and the root gates.
 */
export const VERIFY_SHARDS = ['codecs', 'scripts', 'tests', 'rest'] as const;

export type VerifyShard = (typeof VERIFY_SHARDS)[number];

/**
 * The commands of one shard, given every workspace package that has a `test` script.
 * `tests` takes every package test that `codecs` and `scripts` do not, so a new package is
 * tested without a change here.
 */
export function verifyShardCommands(
  shard: VerifyShard,
  packagesWithTests: readonly string[],
): string[][] {
  const codecs: readonly string[] = CODEC_TEST_PACKAGES;
  const scripts: readonly string[] = SCRIPT_TEST_PACKAGES;
  const missing = [...codecs, ...scripts].filter((name) => !packagesWithTests.includes(name));
  if (missing.length > 0) throw new Error(`no "test" script in: ${missing.join(', ')}`);

  const testsOf = (names: readonly string[]): string[] => names.map((name) => `${name}#test`);
  const turbo = ['pnpm', 'exec', 'turbo', 'run'];
  switch (shard) {
    case 'codecs':
      return [[...turbo, ...testsOf(codecs)]];
    case 'scripts':
      return [[...turbo, ...testsOf(scripts)]];
    case 'tests': {
      const others = packagesWithTests.filter((n) => !codecs.includes(n) && !scripts.includes(n));
      return [[...turbo, 'test:contract', ...testsOf(others)]];
    }
    case 'rest':
      return [
        [...turbo, ...VERIFY_TURBO_TASKS.filter((t) => t !== 'test' && t !== 'test:contract')],
        ...VERIFY_ROOT_SCRIPTS.map((script) => ['pnpm', 'run', script]),
      ];
  }
}
