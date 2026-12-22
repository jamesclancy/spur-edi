import { describe, expect, it } from 'vitest';
import { VERIFY_TURBO_TASKS } from '../src/pipeline.ts';
import { CODEC_TEST_PACKAGES, verifyShardCommands } from '../src/verify-shard.ts';

const withTests = [...CODEC_TEST_PACKAGES, '@spur/api', '@spur/web'];
const turboArgs = (shard: 'codecs' | 'rest'): readonly string[] =>
  verifyShardCommands(shard, withTests)[0]?.slice(3) ?? [];

describe('verify shards', () => {
  it('REQ-CON-010 the two shards together run every package test exactly once', () => {
    const tests = [...turboArgs('codecs'), ...turboArgs('rest')].filter((a) => a.endsWith('#test'));
    expect(tests.sort()).toEqual(withTests.map((name) => `${name}#test`).sort());
  });

  it('REQ-CON-010 the shards run every verify turbo task and the root gates', () => {
    for (const task of VERIFY_TURBO_TASKS.filter((t) => t !== 'test')) {
      expect(turboArgs('rest')).toContain(task);
    }
    expect(verifyShardCommands('rest', withTests).slice(1)).toEqual([
      ['pnpm', 'run', 'license:check'],
      ['pnpm', 'run', 'repo:check'],
    ]);
    expect(verifyShardCommands('codecs', withTests)).toHaveLength(1);
  });

  it('REQ-CON-010 a heavy package without tests fails instead of being skipped', () => {
    expect(() => verifyShardCommands('codecs', ['@spur/api'])).toThrow(/no "test" script/);
  });
});
