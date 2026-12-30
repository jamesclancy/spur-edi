import { describe, expect, it } from 'vitest';
import { VERIFY_TURBO_TASKS } from '../src/pipeline.ts';
import {
  CODEC_TEST_PACKAGES,
  DEDICATED_TEST_SHARDS,
  HEAVY_TEST_PACKAGES,
  HEAVY2_TEST_PACKAGES,
  SCRIPT_TEST_PACKAGES,
  VERIFY_SHARDS,
  type VerifyShard,
  verifyShardCommands,
} from '../src/verify-shard.ts';
import { readRepoFile } from './helpers.ts';

const dedicated = Object.values(DEDICATED_TEST_SHARDS).flat();
const withTests = [...dedicated, '@spur/web', '@spur/worker'];
const turboArgs = (shard: VerifyShard): readonly string[] =>
  verifyShardCommands(shard, withTests)[0]?.slice(3) ?? [];
const allTurboArgs = VERIFY_SHARDS.flatMap((shard) => turboArgs(shard));
const testsIn = (shard: VerifyShard): string[] =>
  turboArgs(shard).filter((a) => a.endsWith('#test'));

describe('verify shards', () => {
  it('REQ-CON-010 the shards together run every package test exactly once', () => {
    const tests = allTurboArgs.filter((a) => a.endsWith('#test'));
    expect(tests.sort()).toEqual(withTests.map((name) => `${name}#test`).sort());
    expect(new Set(tests).size).toBe(tests.length);
  });

  it('REQ-CON-010 no package is listed in two dedicated test shards', () => {
    expect(new Set(dedicated).size).toBe(dedicated.length);
  });

  it('REQ-CON-010 heavy runs engine and infra-cdk, heavy2 runs mapping-graph and api', () => {
    expect(HEAVY_TEST_PACKAGES).toEqual(['@spur/engine', '@spur/infra-cdk']);
    expect(HEAVY2_TEST_PACKAGES).toEqual(['@spur/mapping-graph', '@spur/api']);
    expect(testsIn('heavy')).toEqual(['@spur/engine#test', '@spur/infra-cdk#test']);
    expect(testsIn('heavy2')).toEqual(['@spur/mapping-graph#test', '@spur/api#test']);
    expect(testsIn('codecs')).toEqual(CODEC_TEST_PACKAGES.map((n) => `${n}#test`));
    expect(testsIn('scripts')).toEqual(SCRIPT_TEST_PACKAGES.map((n) => `${n}#test`));
    expect(testsIn('tests')).toEqual(['@spur/web#test', '@spur/worker#test']);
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

  it('REQ-CON-010 a new package is tested in the tests shard only', () => {
    const plus = [...withTests, '@spur/new'];
    for (const shard of VERIFY_SHARDS) {
      const args = verifyShardCommands(shard, plus)[0] ?? [];
      expect(args.includes('@spur/new#test')).toBe(shard === 'tests');
    }
  });

  it('REQ-CON-010 a dedicated package without tests fails instead of being skipped', () => {
    expect(() => verifyShardCommands('codecs', ['@spur/web'])).toThrow(/no "test" script/);
    const withoutApi = withTests.filter((n) => n !== '@spur/api');
    expect(() => verifyShardCommands('tests', withoutApi)).toThrow(
      /no "test" script in: @spur\/api/,
    );
  });

  it('REQ-CON-010 the CI matrix runs every verify shard', () => {
    const workflow = readRepoFile('.github/workflows/ci.yml');
    const match = /^\s+shard: \[([^\]]+)\]$/m.exec(workflow);
    expect(match?.[1]?.split(',').map((s) => s.trim())).toEqual([...VERIFY_SHARDS]);
  });
});
