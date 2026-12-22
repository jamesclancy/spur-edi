import { VERIFY_ROOT_SCRIPTS, VERIFY_TURBO_TASKS } from './pipeline.ts';

/**
 * CI runs `pnpm verify` as two shards on separate runners. These packages' tests are
 * CPU-bound and slow each other and everything else down when they share a runner.
 */
export const CODEC_TEST_PACKAGES = ['@spur/codec-bench', '@spur/edi-core'] as const;

export const VERIFY_SHARDS = ['codecs', 'rest'] as const;

export type VerifyShard = (typeof VERIFY_SHARDS)[number];

/**
 * The commands of one shard, given every workspace package that has a `test` script.
 * `rest` takes whatever `codecs` does not, so a new package is tested without a change here.
 */
export function verifyShardCommands(
  shard: VerifyShard,
  packagesWithTests: readonly string[],
): string[][] {
  const heavy: readonly string[] = CODEC_TEST_PACKAGES;
  const missing = heavy.filter((name) => !packagesWithTests.includes(name));
  if (missing.length > 0) throw new Error(`no "test" script in: ${missing.join(', ')}`);

  const tests = packagesWithTests
    .filter((name) => heavy.includes(name) === (shard === 'codecs'))
    .map((name) => `${name}#test`);
  const turbo = ['pnpm', 'exec', 'turbo', 'run'];
  if (shard === 'codecs') return [[...turbo, ...tests]];
  return [
    [...turbo, ...VERIFY_TURBO_TASKS.filter((task) => task !== 'test'), ...tests],
    ...VERIFY_ROOT_SCRIPTS.map((script) => ['pnpm', 'run', script]),
  ];
}
