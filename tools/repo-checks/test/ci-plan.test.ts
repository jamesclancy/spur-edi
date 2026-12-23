import { describe, expect, it } from 'vitest';
import { type CiPlanInput, planCi, runAllReason } from '../src/ci-plan.ts';
import { CODEC_TEST_PACKAGES, SCRIPT_TEST_PACKAGES } from '../src/verify-shard.ts';
import { packagesWithScript } from '../src/workspace.ts';
import { repoRoot } from './helpers.ts';

const packagesWithTests = [
  ...CODEC_TEST_PACKAGES,
  ...SCRIPT_TEST_PACKAGES,
  '@spur/api',
  '@spur/web',
];
const hashes: Record<string, string> = Object.fromEntries([
  ...packagesWithTests.map((name) => [`${name}#test`, 'a']),
  ['@spur/api#test:contract', 'a'],
  ['@spur/api#test:int', 'a'],
  ['@spur/db#test:int', 'a'],
  ['@spur/web#build', 'a'],
  ['//#lint', 'a'],
]);

/** A pull request whose head hashes differ from its base only in `changedTasks`. */
function pr(
  changedTasks: string[],
  changedFiles: string[] = ['packages/x/src/index.ts'],
): CiPlanInput {
  const headHashes = { ...hashes };
  for (const task of changedTasks) headHashes[task] = 'b';
  return {
    event: 'pull_request',
    changedFiles,
    headHashes,
    baseHashes: hashes,
    packagesWithTests,
    packagesWithIntegrationTests: ['@spur/api', '@spur/db'],
  };
}

const everything = {
  verifyShards: ['codecs', 'scripts', 'tests', 'rest'],
  e2e: true,
  osv: true,
  stack: true,
  integration: ['@spur/api', '@spur/db'],
};

describe('CI plan', () => {
  it.each(['push', 'merge_group'])('REQ-CON-010 a %s event runs every job', (event) => {
    expect(planCi({ ...pr([]), event })).toEqual({ runAll: `${event} event`, ...everything });
  });

  it('REQ-CON-010 a pull request that changes no task hash runs only verify (rest)', () => {
    expect(planCi(pr(['//#lint'], ['specs/wp/WP-001.md']))).toEqual({
      runAll: null,
      verifyShards: ['rest'],
      e2e: false,
      osv: false,
      stack: false,
      integration: [],
    });
  });

  it('REQ-CON-010 a changed task hash runs the jobs behind it', () => {
    expect(planCi(pr(['@spur/edi-core#test'])).verifyShards).toEqual(['codecs', 'rest']);
    expect(planCi(pr(['@spur/script-bench#test'])).verifyShards).toEqual(['scripts', 'rest']);
    expect(planCi(pr(['@spur/api#test'])).verifyShards).toEqual(['tests', 'rest']);
    expect(planCi(pr(['@spur/api#test:contract'])).verifyShards).toEqual(['tests', 'rest']);
    expect(planCi(pr(['@spur/web#build'])).e2e).toBe(true);
    expect(planCi(pr(['@spur/web#test'])).e2e).toBe(true);
    expect(planCi(pr(['@spur/db#test:int'])).integration).toEqual(['@spur/db']);
  });

  it('REQ-CON-010 a task missing at the base counts as changed', () => {
    const input = pr([]);
    const { '@spur/api#test:int': _, ...baseHashes } = input.baseHashes;
    expect(planCi({ ...input, baseHashes }).integration).toEqual(['@spur/api']);
    const headHashes = { ...input.headHashes };
    delete headHashes['@spur/web#test'];
    expect(planCi({ ...input, headHashes }).e2e).toBe(true);
  });

  it('REQ-CON-010 the lockfile and osv gate files run osv-scanner; stack files run the local stack', () => {
    expect(planCi(pr([], ['tools/repo-checks/osv-exceptions.json'])).osv).toBe(true);
    expect(planCi(pr([], ['tools/stack-health/src/config.ts'])).stack).toBe(true);
  });

  it.each([
    '.github/workflows/ci.yml',
    'docker/compose.yaml',
    'pnpm-lock.yaml',
    'package.json',
    'turbo.json',
    'tools/repo-checks/src/ci-plan.ts',
    'tools/repo-checks/src/verify-shard.ts',
  ])('REQ-CON-010 a pull request that changes %s runs every job', (file) => {
    const plan = planCi(pr([], [file]));
    expect(plan.runAll).toBe(`${file} changed`);
    expect({ ...plan, runAll: null, stack: true }).toEqual({ runAll: null, ...everything });
  });

  it('REQ-CON-010 Markdown and nested files alone do not run everything', () => {
    expect(runAllReason(['README.md', 'specs/sections/17-testing.md', 'apps/web/src/a.ts'])).toBe(
      null,
    );
  });
});

describe('workspace packages', () => {
  it('REQ-CON-010 lists packages by script, sorted, without the root package', () => {
    const tested = packagesWithScript(repoRoot, 'test');
    expect(tested).toContain('@spur/repo-checks');
    expect(tested).toEqual([...tested].sort());
    expect(packagesWithScript(repoRoot, 'test:int')).not.toContain('@spur/repo-checks');
  });
});
