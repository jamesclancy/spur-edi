import { describe, expect, it } from 'vitest';
import { VERIFY_TURBO_TASKS } from '../src/pipeline.ts';
import {
  CODEC_TEST_PACKAGES,
  SCRIPT_TEST_PACKAGES,
  VERIFY_SHARDS,
  type VerifyShard,
  verifyShardCommands,
} from '../src/verify-shard.ts';

const withTests = [...CODEC_TEST_PACKAGES, ...SCRIPT_TEST_PACKAGES, '@spur/api', '@spur/web'];
const turboArgs = (shard: VerifyShard): readonly string[] =>
  verifyShardCommands(shard, withTests)[0]?.slice(3) ?? [];
const allTurboArgs = VERIFY_SHARDS.flatMap((shard) => turboArgs(shard));

describe('verify shards', () => {
  it('REQ-CON-010 the shards together run every package test exactly once', () => {
    const tests = allTurboArgs.filter((a) => a.endsWith('#test'));
    expect(tests.sort()).toEqual(withTests.map((name) => `${name}#test`).sort());
  });

  it('REQ-CON-010 the shards run every verify turbo task once and the root gates', () => {
    for (const task of VERIFY_TURBO_TASKS.filter((t) => t !== 'test')) {
      expect(allTurboArgs.filter((a) => a === task)).toHaveLength(1);
    }
    expect(verifyShardCommands('rest', withTests).slice(1)).toEqual([
      ['pnpm', 'run', 'license:check'],
      ['pnpm', 'run', 'repo:check'],
    ]);
    for (const shard of VERIFY_SHARDS.filter((s) => s !== 'rest')) {
      expect(verifyShardCommands(shard, withTests)).toHaveLength(1);
    }
  });

  it('REQ-CON-010 a new package is tested in the tests shard', () => {
    const args = verifyShardCommands('tests', [...withTests, '@spur/new'])[0] ?? [];
    expect(args).toContain('@spur/new#test');
  });

  it('REQ-CON-010 a heavy package without tests fails instead of being skipped', () => {
    expect(() => verifyShardCommands('codecs', ['@spur/api'])).toThrow(/no "test" script/);
    expect(() => verifyShardCommands('tests', [...CODEC_TEST_PACKAGES])).toThrow(
      /no "test" script in: @spur\/script-runtime/,
    );
  });
});
