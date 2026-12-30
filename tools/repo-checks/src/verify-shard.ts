import { VERIFY_ROOT_SCRIPTS, VERIFY_TURBO_TASKS } from './pipeline.ts';

/**
 * CI runs `pnpm verify` as six shards on separate runners, to keep the slowest one short.
 * These packages' tests are CPU-bound and slow each other and everything else down when
 * they share a runner.
 */
export const CODEC_TEST_PACKAGES = ['@spur/codec-bench', '@spur/edi-core'] as const;

/** The sandbox tests: long, CPU-bound, and checked against CPU-time limits. */
export const SCRIPT_TEST_PACKAGES = ['@spur/script-runtime', '@spur/script-bench'] as const;

/**
 * The two slowest unit test suites (vitest seconds with coverage, sharing 4 vCPUs, on
 * 2026-12-30: engine 503, infra-cdk 373). Together in `tests` they set CI wall time.
 */
export const HEAVY_TEST_PACKAGES = ['@spur/engine', '@spur/infra-cdk'] as const;

/** The next two slowest (mapping-graph 369, api 308 vitest seconds). */
export const HEAVY2_TEST_PACKAGES = ['@spur/mapping-graph', '@spur/api'] as const;

/**
 * codecs, scripts, heavy and heavy2 run their packages' unit tests; tests runs every other
 * unit test and the contract checks; rest runs typecheck, lint, build and the root gates.
 */
export const VERIFY_SHARDS = ['codecs', 'scripts', 'heavy', 'heavy2', 'tests', 'rest'] as const;

export type VerifyShard = (typeof VERIFY_SHARDS)[number];

/** The packages each dedicated test shard runs; `tests` takes every package not listed. */
export const DEDICATED_TEST_SHARDS = {
  codecs: CODEC_TEST_PACKAGES,
  scripts: SCRIPT_TEST_PACKAGES,
  heavy: HEAVY_TEST_PACKAGES,
  heavy2: HEAVY2_TEST_PACKAGES,
} as const satisfies Partial<Record<VerifyShard, readonly string[]>>;

/**
 * The commands of one shard, given every workspace package that has a `test` script.
 * `tests` takes every package test that the dedicated shards do not, so a new package is
 * tested without a change here.
 */
export function verifyShardCommands(
  shard: VerifyShard,
  packagesWithTests: readonly string[],
): string[][] {
  const dedicated: readonly string[] = Object.values(DEDICATED_TEST_SHARDS).flat();
  const missing = dedicated.filter((name) => !packagesWithTests.includes(name));
  if (missing.length > 0) throw new Error(`no "test" script in: ${missing.join(', ')}`);

  const testsOf = (names: readonly string[]): string[] => names.map((name) => `${name}#test`);
  const turbo = ['pnpm', 'exec', 'turbo', 'run'];
  switch (shard) {
    case 'codecs':
    case 'scripts':
    case 'heavy':
    case 'heavy2':
      return [[...turbo, ...testsOf(DEDICATED_TEST_SHARDS[shard])]];
    case 'tests': {
      const others = packagesWithTests.filter((n) => !dedicated.includes(n));
      return [[...turbo, 'test:contract', ...testsOf(others)]];
    }
    case 'rest':
      return [
        [...turbo, ...VERIFY_TURBO_TASKS.filter((t) => t !== 'test' && t !== 'test:contract')],
        ...VERIFY_ROOT_SCRIPTS.map((script) => ['pnpm', 'run', script]),
      ];
  }
}
